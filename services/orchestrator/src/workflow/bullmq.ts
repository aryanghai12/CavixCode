import type { ReviewJob } from "@cavix/core";
import type { WorkflowEngine, ReviewHandler, SubmitResult, EngineLogger } from "./engine.ts";

// BullMqEngine is the MVP durable backend: a Redis-backed queue with retries and
// exponential backoff. It implements the same WorkflowEngine port as InlineEngine
// and the future TemporalEngine.
//
// `bullmq` is an OPTIONAL dependency: the lightweight install (and all hermetic
// tests) do not need it. We therefore import it lazily through a non-literal
// specifier so the type checker never requires the package to be present; if an
// operator selects this backend without installing bullmq, construction fails
// with a clear, actionable error instead of a build break.

const BULLMQ = "bullmq";

interface MinimalQueue {
  add(name: string, data: unknown, opts?: unknown): Promise<{ id?: string }>;
  on?(event: "error", handler: (err: Error) => void): void;
  close(): Promise<void>;
}
interface MinimalWorker {
  on?(event: "error", handler: (err: Error) => void): void;
  close(): Promise<void>;
}
interface MinimalBullMq {
  Queue: new (name: string, opts: unknown) => MinimalQueue;
  Worker: new (
    name: string,
    processor: (job: { data: ReviewJob }) => Promise<void>,
    opts: unknown,
  ) => MinimalWorker;
}

export interface BullMqEngineOptions {
  /** Redis connection (ioredis-shaped): host/port plus optional auth + TLS. */
  connection: { host: string; port: number; username?: string; password?: string; tls?: unknown };
  queueName?: string;
  retries?: number;
  backoffMs?: number;
  /** Reviews running at once in this process. Default 3. */
  concurrency?: number;
  logger?: EngineLogger;
}

const noopLogger: EngineLogger = { info() {}, error() {} };

export class BullMqEngine implements WorkflowEngine {
  private readonly opts: BullMqEngineOptions;
  private readonly logger: EngineLogger;
  private queue: MinimalQueue | null = null;
  private worker: MinimalWorker | null = null;
  private handler: ReviewHandler | null = null;

  constructor(opts: BullMqEngineOptions) {
    this.opts = opts;
    this.logger = opts.logger ?? noopLogger;
  }

  private async lib(): Promise<MinimalBullMq> {
    try {
      return (await import(BULLMQ)) as unknown as MinimalBullMq;
    } catch {
      throw new Error(
        "BullMqEngine requires the optional dependency 'bullmq'. Install it (npm i bullmq) or use InlineEngine.",
      );
    }
  }

  private get queueName(): string {
    // BullMQ forbids ':' in queue names (it uses ':' internally for Redis keys).
    return (this.opts.queueName || process.env.CAVIX_QUEUE_NAME || "cavix-reviews").replace(/:/g, "-");
  }

  registerWorker(handler: ReviewHandler): void {
    this.handler = handler;
  }

  /** Start the worker that drains the queue. Call once after registerWorker. */
  async start(): Promise<void> {
    if (!this.handler) throw new Error("BullMqEngine: no worker registered");
    const { Worker } = await this.lib();
    const handler = this.handler;
    this.worker = new Worker(
      this.queueName,
      async (job: { data: ReviewJob }) => {
        await handler(job.data);
      },
      // BullMQ defaults to ONE. A review takes minutes, so one large pull request
      // held up every other repository, and a new push could never replace the
      // review it made obsolete because nothing was free to pick it up.
      { connection: this.opts.connection, concurrency: Math.max(1, this.opts.concurrency ?? 3) },
    );
    // Without a listener a dropped Redis connection is an unhandled 'error' and
    // takes the process down instead of being retried.
    this.worker.on?.("error", this.reporter("bullmq worker error"));
    this.logger.info("bullmq worker started", { queue: this.queueName, concurrency: Math.max(1, this.opts.concurrency ?? 3) });
  }

  /**
   * Log a connection error, once per message per half minute.
   *
   * The client reconnects several times a second and reports each attempt, so an
   * hour of Redis being away buried everything else in the log.
   */
  private reporter(msg: string): (err: Error) => void {
    let last = "";
    let at = 0;
    return (err) => {
      if (err.message === last && Date.now() - at < 30_000) return;
      last = err.message;
      at = Date.now();
      this.logger.error(msg, { err: err.message });
    };
  }

  async submit(job: ReviewJob): Promise<SubmitResult> {
    if (!this.queue) {
      const { Queue } = await this.lib();
      this.queue = new Queue(this.queueName, { connection: this.opts.connection });
      this.queue.on?.("error", this.reporter("bullmq queue error"));
    }
    const added = await this.queue.add("review", job, {
      attempts: (this.opts.retries ?? 2) + 1,
      backoff: { type: "exponential", delay: this.opts.backoffMs ?? 2000 },
      removeOnComplete: true,
      removeOnFail: 100,
      // Idempotency: BullMQ dedupes jobs that share a jobId.
      jobId: job.idempotency_key,
    });
    return { id: added.id ?? job.idempotency_key };
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
