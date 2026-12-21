import type { Finding } from "@cavix/core";
import type { LedgerEntry } from "./ledger.ts";

// Re-review identity.
//
// The ledger keys a finding by a hash of its path, category and title. That is
// exact, and a model is not: asked about the same code twice it says "Missing
// null check on user" the first time and "user may be undefined before access"
// the second. With exact matching the first entry looked FIXED (nothing
// re-reported it) and the second looked NEW, so every push "resolved" findings
// nobody had touched and then re-posted them as fresh inline comments. That is
// the noise people read as Cavix not understanding its own earlier review.
//
// So before reconciling, each new finding is matched against the open entries
// in the same file: near the same line, and about the same thing. A match takes
// the entry's fingerprint, which makes the rest of the machinery (ledger
// counting, inline comment reconciliation) see one finding raised twice.

/** How far a finding may move between reviews and still be the same one. */
export const MATCH_LINE_WINDOW = 8;

/**
 * Give each finding the fingerprint of the open (or dismissed) ledger entry it re-raises.
 *
 * Returns new Finding objects; the input is not mutated. Each entry is claimed
 * at most once, best match first, so two distinct findings near each other do
 * not collapse into one identity.
 */
export function matchPriorFindings(prior: readonly LedgerEntry[], findings: readonly Finding[]): Finding[] {
  // Dismissed entries take part too. A finding somebody waved away comes back in
  // new words as readily as an open one, and only a match can recognise it.
  const open = prior.filter((e) => e.state === "open" || e.state === "dismissed");
  if (open.length === 0) return findings.map((f) => ({ ...f }));

  type Pair = { fi: number; ei: number; score: number };
  const pairs: Pair[] = [];
  findings.forEach((f, fi) => {
    open.forEach((e, ei) => {
      const s = similarity(f, e);
      if (s > 0) pairs.push({ fi, ei, score: s + (e.state === "open" ? 0.5 : 0) });
    });
  });
  pairs.sort((a, b) => b.score - a.score);

  const takenF = new Set<number>();
  const takenE = new Set<number>();
  const out = findings.map((f) => ({ ...f }));
  for (const p of pairs) {
    if (takenF.has(p.fi) || takenE.has(p.ei)) continue;
    takenF.add(p.fi);
    takenE.add(p.ei);
    out[p.fi].fingerprint = open[p.ei].fingerprint;
  }
  return out;
}

/**
 * 0 when these cannot be the same finding, otherwise a score where higher is a
 * better match. Rule-based findings match on their rule; model findings need a
 * nearby line AND a shared topic.
 */
export function similarity(f: Finding, e: LedgerEntry): number {
  if (f.path !== e.path && f.path !== e.renamedFrom) return 0;
  if (f.ruleId && e.ruleId) {
    if (f.ruleId !== e.ruleId) return 0;
    return 10 - Math.min(9, Math.abs(f.line - e.line) / 10);
  }
  const distance = Math.abs(f.line - e.line);
  if (distance > MATCH_LINE_WINDOW && e.line > 0) return 0;
  const titleSim = jaccard(tokens(f.title), tokens(e.title));
  const bodySim = e.body ? jaccard(tokens(f.body), tokens(e.body)) : 0;
  const sameCategory = normCategory(f.category) === normCategory(e.category);
  const topical = titleSim >= 0.25 || bodySim >= 0.3 || (sameCategory && (titleSim >= 0.12 || distance <= 2));
  if (!topical) return 0;
  return titleSim * 3 + bodySim * 2 + (sameCategory ? 1 : 0) + (MATCH_LINE_WINDOW - Math.min(distance, MATCH_LINE_WINDOW)) / MATCH_LINE_WINDOW;
}

function normCategory(c: string): string {
  const k = c.toLowerCase().replace(/[^a-z]/g, "");
  if (k === "errorhandling" || k === "reliability") return "correctness";
  if (k === "apibreaking" || k === "api") return "api";
  if (k === "standards" || k === "maintainability") return "maintainability";
  if (k === "tests" || k === "testcoverage") return "tests";
  return k;
}

const STOP = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "when", "not", "are", "can", "may",
  "will", "its", "has", "have", "but", "use", "used", "using", "should", "could", "missing", "before",
  "after", "without", "which", "than", "then", "there", "their", "does", "is", "be", "of", "on", "in",
]);

function tokens(s: string): Set<string> {
  return new Set(
    (s.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
      .map((t) => t.replace(/s$/, ""))
      .filter((t) => t.length > 2 && !STOP.has(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
