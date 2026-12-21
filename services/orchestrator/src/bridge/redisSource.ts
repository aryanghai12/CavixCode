import { RespClient, type RespValue } from "../redis/resp.ts";
import type { StreamEntry, StreamSource } from "./source.ts";

// RedisStreamSource consumes the Redis Stream the Go edge produces, using a
// consumer group for at-least-once delivery: XREADGROUP hands us new entries,
// XACK confirms them, and a crash mid-review leaves the entry in the group's
// pending list, from which `reclaim` takes it back. Integration-gated (needs a running Redis); the
// bridge logic itself is unit-tested against FakeStreamSource.

/** Longer than the longest review, model timeouts and sandbox included. */
const RECLAIM_IDLE_MS = 45 * 60_000;
const RECLAIM_EVERY_MS = 60_000;
/** Attempts at one entry before it is treated as the problem. */
const MAX_DELIVERIES = 4;

export interface RedisStreamSourceOptions {
  host: string;
  port: number;
  stream: string;
  group: string;
  consumer: string;
  username?: string;
  password?: string;
  tls?: boolean;
}

export class RedisStreamSource implements StreamSource {
  private readonly client: RespClient;
  private readonly opts: RedisStreamSourceOptions;
  private lastReclaim = 0;

  private constructor(client: RespClient, opts: RedisStreamSourceOptions) {
    this.client = client;
    this.opts = opts;
  }

  static async create(opts: RedisStreamSourceOptions): Promise<RedisStreamSource> {
    const client = await RespClient.connect(opts.host, opts.port, { username: opts.username, password: opts.password, tls: opts.tls });
    const source = new RedisStreamSource(client, opts);
    await source.ensureGroup();
    return source;
  }

  // Create the consumer group at the stream's start, creating the stream if it
  // does not exist (MKSTREAM). BUSYGROUP just means it already exists — fine.
  private async ensureGroup(): Promise<void> {
    try {
      await this.client.command("XGROUP", "CREATE", this.opts.stream, this.opts.group, "0", "MKSTREAM");
    } catch (err) {
      if (!(err as Error).message.includes("BUSYGROUP")) throw err;
    }
  }

  async read(count: number, blockMs: number): Promise<StreamEntry[]> {
    const rescued = await this.reclaim(count);
    if (rescued.length > 0) return rescued;
    const reply = await this.client.command(
      "XREADGROUP",
      "GROUP",
      this.opts.group,
      this.opts.consumer,
      "COUNT",
      String(count),
      "BLOCK",
      String(blockMs),
      "STREAMS",
      this.opts.stream,
      ">",
    );
    return parseXReadGroup(reply);
  }

  /**
   * Take back entries that were delivered and never finished.
   *
   * `XREADGROUP ... >` only ever returns NEW entries. One whose worker died, or
   * whose submit failed while Redis was restarting, stayed in the pending list
   * exactly as intended and was then never read again by anything, so the review
   * it asked for silently did not happen.
   *
   * Only entries idle longer than any review takes, so a job in progress is
   * never started twice, and one that keeps failing is given up on rather than
   * retried for ever. Never throws: a Redis too old for XAUTOCLAIM loses this
   * recovery and nothing else.
   */
  private async reclaim(count: number): Promise<StreamEntry[]> {
    if (Date.now() - this.lastReclaim < RECLAIM_EVERY_MS) return [];
    this.lastReclaim = Date.now();
    try {
      const { stream, group, consumer } = this.opts;
      const reply = await this.client.command(
        "XAUTOCLAIM", stream, group, consumer, String(RECLAIM_IDLE_MS), "0-0", "COUNT", String(count),
      );
      const entries = Array.isArray(reply) ? parseXReadGroup([[stream, reply[1] ?? []]]) : [];
      const out: StreamEntry[] = [];
      for (const e of entries) {
        const info = await this.client.command("XPENDING", stream, group, e.id, e.id, "1");
        const row = Array.isArray(info) ? info[0] : null;
        const deliveries = Array.isArray(row) ? Number(row[3]) : 1;
        if (deliveries > MAX_DELIVERIES) await this.ack([e.id]);
        else out.push(e);
      }
      return out;
    } catch {
      return [];
    }
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.client.command("XACK", this.opts.stream, this.opts.group, ...ids);
  }

  /**
   * Backlog from XINFO GROUPS: `lag` (never delivered to this group) plus
   * `pending` (delivered, not yet acked).
   *
   * Returns 0 rather than throwing on anything unexpected. This runs once per
   * pump loop to feed a gauge, and a monitoring call that can break the loop
   * that consumes reviews would be a spectacularly bad trade.
   */
  async depth(): Promise<number> {
    try {
      const reply = (await this.client.command("XINFO", "GROUPS", this.opts.stream)) as unknown;
      for (const group of Array.isArray(reply) ? reply : []) {
        const fields = Array.isArray(group) ? group : [];
        let name = "";
        let lag = 0;
        let pending = 0;
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const k = String(fields[i]);
          const v = fields[i + 1];
          if (k === "name") name = String(v);
          else if (k === "lag" && typeof v === "number") lag = v;
          else if (k === "pending" && typeof v === "number") pending = v;
        }
        if (name === this.opts.group) return lag + pending;
      }
    } catch {
      /* a gauge is never worth the consumer */
    }
    return 0;
  }

  async close(): Promise<void> {
    this.client.close();
  }
}

// Reply shape: null (no data) OR [[streamName, [[id, [f1, v1, ...]], ...]]].
export function parseXReadGroup(reply: RespValue): StreamEntry[] {
  if (reply === null || !Array.isArray(reply)) return [];
  const entries: StreamEntry[] = [];
  for (const streamPair of reply) {
    if (!Array.isArray(streamPair) || streamPair.length < 2) continue;
    const items = streamPair[1];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const id = String(item[0]);
      const fields = item[1];
      if (!Array.isArray(fields)) continue;
      const job = fieldValue(fields, "job");
      if (job !== null) entries.push({ id, job });
    }
  }
  return entries;
}

function fieldValue(fields: RespValue[], key: string): string | null {
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === key) return String(fields[i + 1]);
  }
  return null;
}
