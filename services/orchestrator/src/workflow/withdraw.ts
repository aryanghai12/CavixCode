import { addedLines, SEVERITY_RANK, type Finding, type Severity } from "@cavix/core";
import { BuiltinRuleScanner, SecretScanner } from "@cavix/deterministic";
import type { LedgerEntry } from "@cavix/review-session";
import type { Reviewer } from "../reviewer/reviewer.ts";

// Withdrawing findings Cavix should never have raised, or no longer stands by.
//
// The ledger carries an open finding forward until the code it points at moves.
// That rule is right for a real defect and wrong for a false positive: a demo
// placeholder an older scanner flagged as a leaked key sits in a file nobody
// will ever edit, so it was carried, review after review, as "still open",
// and it held the merge. Nothing about the code made it a finding. Only the
// checks did, and the checks have since been fixed.
//
// So every carried finding is asked the question a fresh one is asked:
//
//   - one a deterministic rule raised is re-scanned with today's rules, over
//     the same added lines a fresh scan is limited to. Not raised again means
//     withdrawn. A scanner is a function, so its silence is evidence.
//   - one a model raised goes back through the grounding judge with the current
//     code. Refuted means withdrawn.
//
// Org policy and cross-repo findings are never withdrawn here: those are the
// owner's own rules and measured facts, not claims for a judge to overrule.

/** The body the secret scanner wrote before entries stored their rule id. */
const LEGACY_SECRET_BODY = /^A value matching a ([\w-]+) pattern is committed in source/;

/** Rule families whose scanners run in-process and can simply be run again. */
const RESCANNABLE = /^(?:secret|builtin)\//;

/** Rule families that are facts by construction and never re-judged. */
const NEVER_WITHDRAWN = /^(?:policy|cross-repo)\//;

/** How many model-raised carried findings one review re-judges. One judge batch. */
const MAX_REJUDGED = 15;

/** The titles CI telemetry gave its warnings, before they stopped being findings. */
const TELEMETRY_TITLE = /^CI pipeline ".+" (?:is \d+% slower than it was|failed \d+% of its recent runs)$/;

/**
 * Was this entry a CI trend rather than a finding?
 *
 * Default-branch CI trends used to be posted as findings and written into the
 * ledger. They are not about the pull request, and their titles carry a
 * percentage that changes every review, so each review minted a fresh entry
 * and carried the last one forever. They are withdrawn without being shown.
 */
export function isTelemetryEntry(e: LedgerEntry): boolean {
  return (e.ruleId ?? "").startsWith("telemetry/") || TELEMETRY_TITLE.test(e.title);
}

/** The in-process rule that raised an entry, or null when it was not one. */
export function rescannableRule(e: LedgerEntry): string | null {
  const id = e.ruleId?.trim();
  if (id) return RESCANNABLE.test(id) ? id : null;
  const legacy = LEGACY_SECRET_BODY.exec(e.body ?? "");
  return legacy ? `secret/${legacy[1]}` : null;
}

/**
 * Entries raised by an in-process scanner that today's scanners, run over the
 * current file and limited to the lines this pull request adds, do not raise.
 *
 * A file that cannot be read is not measured, so nothing in it is withdrawn.
 */
export async function staleScannerEntries(
  entries: readonly LedgerEntry[],
  fileContent: (path: string) => string | null,
  diff: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  const targets = entries
    .map((entry) => ({ entry, rule: rescannableRule(entry) }))
    .filter((t): t is { entry: LedgerEntry; rule: string } => t.rule !== null);
  if (targets.length === 0) return out;

  const added = addedLines(diff);
  const scanners = [new SecretScanner(), new BuiltinRuleScanner()];
  for (const path of new Set(targets.map((t) => t.entry.path))) {
    const content = fileContent(path);
    if (content === null) continue;
    const lines = added.get(path);
    const found = (await Promise.all(scanners.map((s) => s.run([{ path, content }])))).flat();
    const raised = new Set(found.filter((f) => lines?.has(f.line) === true).map((f) => f.ruleId));
    for (const t of targets) {
      if (t.entry.path === path && !raised.has(t.rule)) out.add(t.entry.fingerprint);
    }
  }
  return out;
}

/**
 * Model-raised entries the grounding judge refutes against the current code.
 *
 * Only "rejected" withdraws. "Uncertain" leaves the entry exactly where it was:
 * a finding that was confirmed once is not dropped because a second reading
 * could not decide. A judge that cannot run withdraws nothing.
 */
export async function refutedEntries(
  entries: readonly LedgerEntry[],
  reviewer: Pick<Reviewer, "judge">,
  input: {
    org: string;
    title: string;
    diff: string;
    fileContent: (path: string) => string | null;
    model?: string;
  },
): Promise<{ withdrawn: Set<string>; costUsd: number }> {
  const eligible = entries
    .filter((e) => !NEVER_WITHDRAWN.test(e.ruleId ?? "") && e.category !== "policy")
    .sort((a, b) => SEVERITY_RANK[toSeverity(b.severity)] - SEVERITY_RANK[toSeverity(a.severity)])
    .slice(0, MAX_REJUDGED);
  if (eligible.length === 0) return { withdrawn: new Set(), costUsd: 0 };

  const byFinding = new Map<Finding, string>();
  const findings = eligible.map((e) => {
    const f: Finding = {
      path: e.path,
      line: Math.max(1, e.line),
      severity: toSeverity(e.severity),
      category: e.category,
      title: e.title,
      body: e.body ?? "",
      source: "llm",
      confidence: 0.8,
    };
    byFinding.set(f, e.fingerprint);
    return f;
  });

  const outcome = await reviewer.judge({
    org: input.org,
    title: input.title,
    diff: input.diff,
    findings,
    fileContent: input.fileContent,
    ...(input.model ? { model: input.model } : {}),
  });
  const withdrawn = new Set<string>();
  if (!outcome.judged) return { withdrawn, costUsd: outcome.costUsd };
  for (const r of outcome.rejected) {
    const fp = byFinding.get(r.finding);
    if (fp) withdrawn.add(fp);
  }
  return { withdrawn, costUsd: outcome.costUsd };
}

function toSeverity(s: string): Severity {
  return s === "critical" || s === "high" || s === "medium" || s === "low" || s === "info" ? s : "info";
}
