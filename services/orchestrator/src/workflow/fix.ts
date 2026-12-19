import type { LedgerEntry } from "@cavix/review-session";

// "@cavixcode fix": the open findings' suggestions, applied as one draft pull
// request against the pull request's own branch.
//
// What it applies is exactly what the review offered as committable
// suggestions, nothing the model writes fresh: a reviewer has already read
// those on the page, and a fix pull request that differs from the review it
// came from is one nobody can check. It is always a draft, it targets the
// author's branch rather than the default branch, and Cavix never merges it.

export interface FixPlan {
  /** Whole files at their fixed content. */
  files: Array<{ path: string; content: string }>;
  applied: LedgerEntry[];
  skipped: Array<{ entry: LedgerEntry; reason: string }>;
}

/**
 * Apply every open finding's suggestion that can be applied safely.
 *
 * Safely means: written against the commit being fixed (line numbers from an
 * older commit point at different code), inside the file, and not overlapping
 * another suggestion in the same file. Suggestions are applied bottom-up so an
 * earlier one never shifts the lines of a later one.
 */
export function planFixes(
  entries: readonly LedgerEntry[],
  contentOf: (path: string) => string | null,
  headSha: string,
): FixPlan {
  const applied: LedgerEntry[] = [];
  const skipped: FixPlan["skipped"] = [];
  const byPath = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    if (e.state !== "open" || !e.suggestion) continue;
    if (e.lastSeenSha !== headSha) {
      skipped.push({ entry: e, reason: "raised on an earlier commit; its lines may have moved" });
      continue;
    }
    byPath.set(e.path, [...(byPath.get(e.path) ?? []), e]);
  }

  const files: FixPlan["files"] = [];
  for (const [path, list] of byPath) {
    const content = contentOf(path);
    if (content === null) {
      for (const e of list) skipped.push({ entry: e, reason: "the file could not be read" });
      continue;
    }
    const lines = content.split("\n");
    let lowest = Number.POSITIVE_INFINITY;
    const seen = new Set<string>();
    let changed = false;
    for (const e of [...list].sort((a, b) => b.line - a.line)) {
      const end = e.endLine !== undefined && e.endLine > e.line ? e.endLine : e.line;
      const key = `${e.line}-${end}:${e.suggestion}`;
      if (seen.has(key)) continue; // the same fix reported twice
      if (e.line < 1 || end > lines.length) {
        skipped.push({ entry: e, reason: "its lines are not in the file" });
        continue;
      }
      if (end >= lowest) {
        skipped.push({ entry: e, reason: "it overlaps another fix in the same place" });
        continue;
      }
      lines.splice(e.line - 1, end - e.line + 1, ...e.suggestion!.split("\n"));
      lowest = e.line;
      seen.add(key);
      applied.push(e);
      changed = true;
    }
    if (changed) files.push({ path, content: lines.join("\n") });
  }
  return { files, applied, skipped };
}

/** The fix pull request's description. */
export function fixPrBody(plan: FixPlan, pr: number): string {
  const proven = plan.applied.filter((e) => e.fixProven).length;
  const out = [
    `Applies the suggested fixes from Cavix's review of #${pr}.`,
    "",
    "| Finding | Location | Proven in the sandbox |",
    "| :-- | :-- | :-- |",
    ...plan.applied
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
      .map((e) => `| ${e.title.replace(/\|/g, "\\|")} | \`${e.path}:${e.line}\` | ${e.fixProven ? "✅ yes" : "not run"} |`),
  ];
  if (plan.skipped.length > 0) {
    out.push("", "<details>", `<summary>Not applied (${plan.skipped.length})</summary>`, "");
    for (const s of plan.skipped) out.push(`- ${s.entry.title} (\`${s.entry.path}:${s.entry.line}\`): ${s.reason}`);
    out.push("", "</details>");
  }
  out.push(
    "",
    proven === plan.applied.length
      ? "Every change here was run in the sandbox and resolved the reproduction."
      : "Review each change before merging: only the ones marked proven were run in the sandbox.",
    "",
    "<sub>Opened by Cavix as a draft. Merging it into the pull request's branch is your call; Cavix never merges.</sub>",
  );
  return out.join("\n");
}
