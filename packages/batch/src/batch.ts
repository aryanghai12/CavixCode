import type { Finding } from "@cavix/core";
import type { Verifier } from "@cavix/verifier";
import { proposeModernization, verifyModernization, type Migration } from "@cavix/legacy";

// Modernization at scale. Each candidate change is independently gated through the
// SAME Stage 10 verification — a migration that doesn't verify is excluded, never
// applied. The output is a per-change ledger plus the verified changes grouped by
// repo (ready to become human-approvable fix PRs).

export interface MigrationTarget {
  repo: string;
  file: { path: string; content: string };
  finding: Finding;
}

export interface BatchOptions {
  verifier: Verifier;
  concurrency?: number;
  /** Extra scaffolding files needed so the sandbox can build/test (e.g. package.json). */
  scaffolding?: Array<{ path: string; content: string }>;
  onProgress?: (done: number, total: number) => void;
}

export interface BatchChangeResult {
  repo: string;
  path: string;
  proposed: boolean;
  verified: boolean;
  status: string;
  reason: string;
  migration?: Migration;
  /** The migrated file content, present only when verified. */
  newContent?: string;
}

export interface BatchResult {
  results: BatchChangeResult[];
  proposedCount: number;
  verifiedCount: number;
  excludedCount: number;
}

export async function runBatchModernization(targets: MigrationTarget[], opts: BatchOptions): Promise<BatchResult> {
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const scaffolding = opts.scaffolding ?? [{ path: "package.json", content: "{}" }];
  const results: BatchChangeResult[] = new Array(targets.length);
  let done = 0;

  // Changes to ONE file run one after another, each on top of the last verified
  // one. Run independently, two fixes to a file produced two versions of it, each
  // missing the other, and the pull request kept whichever was written last.
  const files = new Map<string, number[]>();
  targets.forEach((t, i) => {
    const key = `${t.repo}\u0000${t.file.path}`;
    const list = files.get(key);
    if (list) list.push(i);
    else files.set(key, [i]);
  });
  const queue = [...files.values()];

  // Simple bounded-concurrency pool: different files verify in parallel sandboxes.
  let next = 0;
  async function worker() {
    while (true) {
      const group = queue[next++];
      if (!group) return;
      let content = targets[group[0]].file.content;
      for (const i of group) {
        results[i] = await processOne(targets[i], content, opts.verifier, scaffolding);
        content = results[i].newContent ?? content;
        opts.onProgress?.(++done, targets.length);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));

  const verifiedCount = results.filter((r) => r.verified).length;
  const proposedCount = results.filter((r) => r.proposed).length;
  return { results, proposedCount, verifiedCount, excludedCount: proposedCount - verifiedCount };
}

async function processOne(t: MigrationTarget, content: string, verifier: Verifier, scaffolding: Array<{ path: string; content: string }>): Promise<BatchChangeResult> {
  const proposal = proposeModernization(t.finding, content);
  if (!proposal) {
    return { repo: t.repo, path: t.file.path, proposed: false, verified: false, status: "SKIPPED", reason: "no migration template for this finding" };
  }
  const newContent = applyMigration(content, proposal.migration, t.finding.line);
  const ctx = { org: "batch", files: [...scaffolding, { path: t.file.path, content: newContent }] };
  const vm = await verifyModernization(proposal, verifier, ctx);
  return {
    repo: t.repo,
    path: t.file.path,
    proposed: true,
    verified: vm.suggest,
    status: vm.result.status,
    reason: vm.suggest ? "migration verified — preserves behavior" : `excluded: ${vm.result.reason}`,
    migration: proposal.migration,
    newContent: vm.suggest ? newContent : undefined,
  };
}

/**
 * Group verified changes by repo (each group → one human-approvable PR). When a
 * file has several, the last one carries all of them.
 */
export function verifiedChangesByRepo(result: BatchResult): Map<string, BatchChangeResult[]> {
  const byRepo = new Map<string, BatchChangeResult[]>();
  for (const r of result.results) {
    if (!r.verified) continue;
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, []);
    byRepo.get(r.repo)!.push(r);
  }
  return byRepo;
}

// Replace the migration's `before` line with `after`, preserving indentation.
// The finding's own line first: the same statement often appears more than once,
// and rewriting the first occurrence fixes code nobody reported.
function applyMigration(content: string, migration: Migration, line: number): string {
  const lines = content.split("\n");
  const is = (i: number) => lines[i]?.trim() === migration.before.trim();
  const at = is(line - 1) ? line - 1 : lines.findIndex((_, i) => is(i));
  if (at !== -1) {
    const indent = lines[at].slice(0, lines[at].length - lines[at].trimStart().length);
    lines[at] = indent + migration.after.trim();
  }
  return lines.join("\n");
}
