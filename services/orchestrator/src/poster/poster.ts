import {
  parseUnifiedDiff,
  anchorLines,
  SEVERITY_RANK,
  type AnchorLine,
  type ChangeCohort,
  type DiffFile,
  type FileChange,
  type Finding,
  type PrCheck,
  type ReviewResult,
  type Severity,
  type Verification,
} from "@cavix/core";
import type { CallTrace } from "@cavix/analyzer";
import { fingerprintOf, type LedgerEntry } from "@cavix/review-session";
import {
  CHECK_NAME,
  INLINE_MARKER,
  REVIEW_MARKER,
  type DiffLimitation,
  type InlineComment,
  type PlatformName,
  type ReviewEvent,
  type ReviewSubmission,
} from "../github/client.ts";
import type { PreMergeResult } from "../policy/preMerge.ts";
import { ALL_SECTIONS, type ReviewSections } from "../byok/reviewConfig.ts";
import { renderSequenceDiagram } from "./mermaid.ts";

// The poster renders everything a human sees on the pull request, laid out the
// way the best AI reviewers lay it out, so a reviewer who has used one of them
// knows where everything is at a glance:
//
//   1. The PR DESCRIPTION gets "Summary by Cavix": release notes. The changes
//      the pull request brings, grouped by kind, each stated as its effect.
//      Never a list of files. Cavix owns only the block between its markers.
//   2. One sticky WALKTHROUGH comment, edited in place on every push: the
//      walkthrough paragraph, the change table (files grouped by purpose into a
//      few cohorts), a sequence diagram when there is a real flow, the effort
//      estimate, and the title and description checks.
//   3. The REVIEW: "Actionable comments posted: N", then folded sections for
//      everything that is not an inline comment. Nothing is said twice.
//   4. INLINE comments: kind and severity, a one-sentence bold headline, the
//      explanation, the proof when Cavix reproduced it, the fix as a diff, a
//      committable suggestion when it is safe, and a prompt for an AI agent.
//
// Visual language: a small, fixed set of markers, owned by this file. Text the
// model wrote has any emoji stripped (see `plain`), so the only markers on the
// page are these, used the same way everywhere.

/** Severity, as the second half of every comment header. */
const SEVERITY_BADGE: Record<Severity, string> = {
  critical: "🔴 Critical",
  high: "🟠 Major",
  medium: "🟡 Minor",
  low: "🔵 Trivial",
  info: "⚪ Info",
};

/** The markers this file may emit. Tests hold the poster to exactly this set. */
export const APPROVED_MARKERS = [
  "🔴", "🟠", "🟡", "🔵", "⚪", "⚠️", "🔒", "⚡", "🛠️", "🧪", "💥", "🔑", "📏", "🔬", "🐛", "♻️",
  "📝", "🤖", "🧹", "📜", "📥", "📒", "🚫", "🔁", "✅", "❌", "⏭️", "🛡️", "🧭", "🎯", "⏱️", "🪧",
  "🎉", "📊", "⬢",
] as const;

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

/**
 * The block Cavix owns inside the PR description. Everything outside these
 * markers belongs to the author and is never touched.
 */
export const SUMMARY_START = "<!-- cavix:summary:start -->";
export const SUMMARY_END = "<!-- cavix:summary:end -->";

/** Hidden marker on the sticky walkthrough comment, so a re-review edits it. */
export const WALKTHROUGH_MARKER = "<!-- cavix:walkthrough -->";

/** How each host is named in prose. */
const PLATFORM_LABEL: Record<PlatformName, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  "bitbucket-server": "Bitbucket Data Center",
  "azure-devops": "Azure DevOps",
};

/** Marker a RESOLVED inline comment carries instead of its live fingerprint. */
const RESOLVED_MARKER_PREFIX = "<!-- cavix:inline:resolved=";

/** GitHub rejects a review body over 65536 chars; stay clear of the edge. */
const MAX_BODY = 60000;
/** Beyond this the change table stops being a summary. */
const MAX_COHORT_ROWS = 12;

/**
 * What we need to deep-link a file and line. Optional throughout: without it
 * the output still names every path and line, just without hyperlinks.
 */
export interface ReviewLinkRef {
  owner: string;
  repo: string;
  /** Head commit; blob permalinks are pinned to it so they never drift. */
  headSha: string;
  /** Browser root of the host, no trailing slash. From `ReviewPlatform.webUrl`. */
  host?: string;
  /** Which host's URL grammar to use. Defaults to GitHub. */
  platform?: PlatformName;
  /** The pull request number, for links back to the pull request itself. */
  number?: number;
  /** The base commit, for the "reviewed between" line. */
  baseSha?: string;
}

/** Measurements from earlier stages, stated in the review details only when measured. */
export interface ScopeSignals {
  astSymbols?: number;
  tools?: number;
  agents?: number;
  consumers?: number;
  ciRuns?: number;
}

/** What this push changed about the review. */
export interface ReviewDelta {
  fromSha: string;
  toSha: string;
  commits?: number;
  filesReread: number;
  unchangedFiles: number;
}

export interface ImpactSite {
  path: string;
  line?: number;
}

export interface ImpactScope {
  symbol?: string;
  path?: string;
  signatureChanged?: boolean;
  callSites?: ImpactSite[];
  consumers?: string[];
  publicExports?: string[];
  tests?: { selected: number; passed: number; failed: number };
  resolution?: "exact" | "heuristic";
  depth?: number;
}

export interface RouteReach {
  method: string;
  route: string;
  guarded: boolean;
}

export interface PosterOptions {
  ref?: ReviewLinkRef;
  /** Put the summary (release notes) in the review too: neither the description nor the walkthrough could be written. */
  includeSummary?: boolean;
  /** Findings the sandbox disproved and Cavix therefore did not post. */
  suppressedCount?: number;
  /** Findings the grounding judge refuted against the code and Cavix did not post. */
  refutedCount?: number;
  /** Findings the grounding judge could not confirm from the code and Cavix did not post. */
  unconfirmedCount?: number;
  /**
   * Default-branch CI trends. Context for the reader, never a finding: not
   * counted, not inline, not in the check, never blocking.
   */
  ciTrends?: Finding[];
  preMerge?: PreMergeResult;
  requestChanges?: boolean;
  sections?: ReviewSections;
  signals?: ScopeSignals;
  trace?: CallTrace;
  blockUnavailable?: boolean;
  platform?: PlatformName;
  /** Kept for compatibility; badges are no longer rendered. */
  badges?: boolean;
  capabilities?: { blockingReview?: boolean };
  diffLimitations?: DiffLimitation[];
  carried?: LedgerEntry[];
  resolved?: LedgerEntry[];
  ledgerKnown?: boolean;
  delta?: ReviewDelta;
  impact?: ImpactScope;
  historyRewritten?: boolean;
  routeMix?: Record<string, number>;
  reachableFrom?: RouteReach[];
  blockingFindings?: number;
  /** Files the owner's path filters excluded from this review. */
  excludedFiles?: string[];
  /** Link to the sticky walkthrough comment, when it was posted. */
  walkthroughUrl?: string;
}

export interface BuiltReview {
  submission: ReviewSubmission;
  /** Findings posted as inline comments. */
  inlineCount: number;
  /** Findings whose detail lives in the review body (outside the diff, nitpicks, or inline off). */
  offDiffCount: number;
  verifiedCount: number;
  /** Actionable findings (inline plus outside-diff), as the header counts them. */
  actionableCount: number;
  nitpickCount: number;
}

export interface CheckOutput {
  title: string;
  summary: string;
}

// ── classification ────────────────────────────────────────────────────────────

function isVerified(f: Finding): boolean {
  return f.verification?.status === "VERIFIED";
}

/**
 * A nitpick is a minor, non-security, unproven finding. Nitpicks are listed in
 * the review body rather than posted inline, so the inline conversation carries
 * only what somebody should act on.
 */
export function isNitpick(f: Finding): boolean {
  if (isVerified(f) || f.immutable) return false;
  if (f.category === "security" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium) return false;
  return SEVERITY_RANK[f.severity] <= SEVERITY_RANK.low;
}

type Kind = "issue" | "security" | "performance" | "refactor" | "tests" | "breaking" | "secret" | "policy";

const KIND_LABEL: Record<Kind, string> = {
  issue: "⚠️ Potential issue",
  security: "🔒 Security",
  performance: "⚡ Performance",
  refactor: "🛠️ Refactor suggestion",
  tests: "🧪 Test coverage",
  breaking: "💥 Breaking change",
  secret: "🔑 Leaked secret",
  policy: "📏 Policy",
};

function kindOf(f: Finding): Kind {
  if (f.source === "policy") return "policy";
  if (f.source === "secret") return "secret";
  if (f.category === "security") return "security";
  if (f.category === "performance") return "performance";
  if (f.category === "tests" || f.category === "test-coverage") return "tests";
  if (f.category === "maintainability" || f.category === "standards") return "refactor";
  if (f.category === "api" || f.category === "api-breaking") return "breaking";
  return "issue";
}

/** "_⚠️ Potential issue_ | _🟠 Major_", with the proof mark when Cavix ran it. */
function header(f: Finding): string {
  const verified = isVerified(f) ? " | _🔬 Verified_" : "";
  return `_${KIND_LABEL[kindOf(f)]}_ | _${SEVERITY_BADGE[f.severity]}_${verified}`;
}

/** The headline as a sentence: bold, ending in a full stop. */
function headline(f: Finding): string {
  const t = plain(f.title).trim().replace(/[.:;,]+$/, "");
  return `**${t}.**`;
}

function bySeverity(a: Finding, b: Finding): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.path.localeCompare(b.path) || a.line - b.line;
}

/** Head-file text per path and line, read off the diff, for "before" in a fix. */
type LineText = Map<string, Map<number, string>>;

function lineTextOf(files: DiffFile[]): LineText {
  const out: LineText = new Map();
  for (const f of files) {
    const m = new Map<number, string>();
    for (const h of f.hunks) for (const l of h.lines) if (l.newLineNo !== undefined) m.set(l.newLineNo, l.content);
    out.set(f.path, m);
  }
  return out;
}

// ── the review submission ─────────────────────────────────────────────────────

export function buildReviewSubmission(
  result: ReviewResult,
  diff: string,
  opts: PosterOptions = {},
): BuiltReview {
  const files = parseUnifiedDiff(diff);
  const anchors = anchorLines(files);
  const text = lineTextOf(files);
  const sections = opts.sections ?? ALL_SECTIONS;
  const platform = opts.platform ?? opts.ref?.platform ?? "github";

  const ordered = [...result.findings].sort(bySeverity);
  const inline: InlineComment[] = [];
  const inlineFindings: Finding[] = [];
  const outside: Finding[] = [];
  const nitpicks: Finding[] = [];

  for (const f of ordered) {
    if (isNitpick(f)) {
      nitpicks.push(f);
      continue;
    }
    const lines = anchors.get(f.path);
    const anchor = sections.inlineFindings && lines ? anchorFor(f, lines, platform) : null;
    if (anchor) {
      inlineFindings.push(f);
      inline.push({
        path: f.path,
        line: anchor.line,
        ...(anchor.startLine !== undefined ? { startLine: anchor.startLine } : {}),
        body: renderInlineBody(f, sections, anchor, platform, text),
      });
    } else {
      outside.push(f);
    }
  }

  const body = renderReviewBody(result, files, inlineFindings, outside, nitpicks, opts, text);
  const event: ReviewEvent = opts.requestChanges ? "REQUEST_CHANGES" : "COMMENT";
  return {
    submission: { body, event, comments: inline },
    inlineCount: inline.length,
    offDiffCount: outside.length + nitpicks.length,
    verifiedCount: ordered.filter(isVerified).length,
    actionableCount: inline.length + outside.length,
    nitpickCount: nitpicks.length,
  };
}

/**
 * Hosts whose inline comments may sit on ANY line the diff shows on the new
 * side, context lines included. Everywhere else an anchor has to be an added
 * line: GitLab needs both old and new line numbers for a context line, and
 * Bitbucket Data Center rejects a lineType that disagrees with the line.
 */
const CONTEXT_ANCHORS: ReadonlySet<PlatformName> = new Set(["github"]);

/** How far a finding may be moved to reach an added line in its own hunk. */
const SNAP_LINES = 3;

/**
 * Pick the line(s) to hang an inline comment on.
 *
 * A finding belongs on the line at fault whenever the host can show it there.
 * It goes to the "outside the diff" fold only when the line is genuinely
 * outside every hunk, which is what that fold is for. It used to be the
 * destination for anything not on an added line, so a finding about the guard
 * one line above a change, still visible in the diff, was filed at the bottom
 * of the review and nobody read it.
 *
 * Multi-line only when both ends are anchorable and in the SAME hunk: GitHub
 * rejects a range that spans two hunks, and one rejected comment is a 422 that
 * sinks the whole review.
 */
function anchorFor(
  f: Finding,
  lines: Map<number, AnchorLine>,
  platform: PlatformName,
): { line: number; startLine?: number } | null {
  const anyLine = CONTEXT_ANCHORS.has(platform);
  const ok = (n: number) => {
    const l = lines.get(n);
    return l !== undefined && (anyLine || l.added);
  };
  const end = f.endLine !== undefined && f.endLine > f.line ? f.endLine : f.line;
  if (end !== f.line && ok(f.line) && ok(end) && lines.get(f.line)!.hunk === lines.get(end)!.hunk) {
    return { line: end, startLine: f.line };
  }
  if (ok(f.line)) return { line: f.line };
  if (end !== f.line && ok(end)) return { line: end };
  // On a host that only takes added lines, a finding on a context line of a
  // hunk moves to the nearest added line of that same hunk, a few lines away
  // at most. Further than that and the comment would point at different code.
  const home = lines.get(f.line);
  if (!home) return null;
  for (let d = 1; d <= SNAP_LINES; d++) {
    for (const n of [f.line + d, f.line - d]) {
      const l = lines.get(n);
      if (l && l.added && l.hunk === home.hunk) return { line: n };
    }
  }
  return null;
}

/** The hidden tag naming which finding an inline comment belongs to. */
export function inlineFingerprint(f: Finding): string {
  return `<!-- cavix:inline:fp=${fingerprintOf(f)} -->`;
}

/** Read the fingerprint back out of a LIVE comment Cavix wrote, or null. */
export function fingerprintFromComment(body: string): string | null {
  const m = /<!--\s*cavix:inline:fp=([0-9a-f]{6,64})\s*-->/.exec(body);
  return m ? m[1] : null;
}

/**
 * One finding, as it reads on the line at fault:
 *
 *   _⚠️ Potential issue_ | _🟠 Major_
 *
 *   **Refund charges the customer instead of refunding.**
 *
 *   Explanation.
 *
 *   ▸ 🔬 Reproduced in a sealed sandbox      (when verified)
 *   ▸ 🐛 Proposed fix                         (the fix as a diff)
 *   ▸ 📝 Committable suggestion               (when it replaces exactly the anchored lines)
 *   ▸ 🤖 Prompt for AI Agents
 */
function renderInlineBody(
  f: Finding,
  sections: ReviewSections,
  anchor: { line: number; startLine?: number },
  platform: PlatformName,
  text: LineText,
): string {
  const parts: string[] = [INLINE_MARKER, inlineFingerprint(f), header(f), "", headline(f)];
  const body = plain(f.body).trim();
  if (body !== "") parts.push("", body);

  const related = relatedLines(f);
  if (related) parts.push("", related);

  if (sections.proof && f.verification?.status === "VERIFIED") parts.push("", ...renderProof(f.verification));

  // One fix, shown once. A committable suggestion when the host can apply it
  // to exactly the lines it was written for; the fix as a diff otherwise.
  // Showing both put the same three lines on the page twice.
  const suggestion = f.suggestion?.replace(/\n+$/, "");
  const span = { start: f.line, end: f.endLine && f.endLine > f.line ? f.endLine : f.line };
  const anchored = { start: anchor.startLine ?? anchor.line, end: anchor.line };
  // A one-click suggestion replaces exactly the anchored lines. Offered only
  // when those are the lines it was written for: otherwise the button would
  // paste a three-line fix over one line and break the file.
  // A suggestion the sandbox ran and watched FAIL is not offered as one click.
  // It is still shown, as a proposed fix, with the result said out loud.
  const v = f.verification;
  const refutedFix = v?.status === "VERIFIED" && v.fixSource !== "suggestion" && v.steps.some((s) => s.step === "after-fix");
  const oneClick =
    !refutedFix &&
    suggestion !== undefined &&
    suggestion.trim() !== "" &&
    (platform === "github" || platform === "gitlab") &&
    span.start === anchored.start &&
    span.end === anchored.end;
  if (oneClick) {
    parts.push(
      "",
      "<details>",
      "<summary>📝 Committable suggestion</summary>",
      "",
      "> [!IMPORTANT]",
      "> Review the change before committing: it replaces the highlighted lines exactly, and nothing else.",
      "",
      // GitLab anchors to the LAST line and is told how many above it to replace.
      // "-0" on a three-line fix pasted all three over one line.
      `${fenceFor(suggestion)}suggestion${platform === "gitlab" ? `:-${anchored.end - anchored.start}+0` : ""}`,
      suggestion,
      fenceFor(suggestion),
      "",
      "</details>",
    );
  } else {
    const fix = renderFix(f, text);
    if (fix.length > 0) parts.push("", ...fix);
    if (fix.length > 0 && refutedFix) {
      parts.push(
        "",
        v?.fixWorks
          ? "<sub>The sandbox did not confirm this exact change; a corrected version of the file did resolve the reproduction.</sub>"
          : "<sub>The sandbox applied this change and the reproduction still failed. Treat it as a direction, not a drop-in fix.</sub>",
      );
    }
  }

  parts.push("", ...agentPrompt(f));
  return parts.join("\n");
}

/** Cross-file evidence, as one quiet line under the explanation. */
function relatedLines(f: Finding): string {
  if (!f.evidence || f.evidence.length === 0) return "";
  const refs = f.evidence
    .filter((e) => e.path && (e.path !== f.path || e.line !== f.line))
    .slice(0, 4)
    .map((e) => `\`${e.path}${e.line ? `:${e.line}` : ""}\`${e.note ? ` (${plain(e.note).trim()})` : ""}`);
  return refs.length > 0 ? `<sub>Related: ${refs.join(" · ")}</sub>` : "";
}

/**
 * The fix, folded. As a diff against the lines it replaces when the diff shows
 * those lines (the reader sees exactly what changes); as plain code otherwise.
 */
function renderFix(f: Finding, text: LineText): string[] {
  const suggestion = f.suggestion?.replace(/\n+$/, "");
  if (!suggestion || suggestion.trim() === "") return [];
  const kind = kindOf(f);
  const label = kind === "refactor" || kind === "performance" || kind === "tests" ? "♻️ Suggested change" : "🐛 Proposed fix";
  const end = f.endLine && f.endLine > f.line ? f.endLine : f.line;
  const lines = text.get(f.path);
  const before: string[] = [];
  for (let n = f.line; n <= end && lines; n++) {
    const t = lines.get(n);
    if (t === undefined) {
      before.length = 0;
      break;
    }
    before.push(t);
  }
  const fence = fenceFor([...before, suggestion].join("\n"));
  const block =
    before.length > 0
      ? [`${fence}diff`, ...before.map((l) => `-${l}`), ...suggestion.split("\n").map((l) => `+${l}`), fence]
      : [fence + fenceLang(f.path), suggestion, fence];
  return ["<details>", `<summary>${label}</summary>`, "", ...block, "", "</details>"];
}

/**
 * The finding restated as an instruction for an AI coding agent: where, what,
 * and how to fix it, in one block a developer can paste into their editor.
 */
function agentPrompt(f: Finding): string[] {
  const where = f.endLine && f.endLine > f.line ? `lines ${f.line} - ${f.endLine}` : `line ${f.line}`;
  const text = [
    `In ${f.path} around ${where}: ${plain(f.title).trim().replace(/[.:;,]+$/, "")}.`,
    plain(f.body).replace(/```[\s\S]*?```/g, "").replace(/\s+/g, " ").trim(),
    f.suggestion
      ? "Apply the proposed fix, keep the surrounding behaviour unchanged, and update any affected tests."
      : "Fix it without changing unrelated behaviour, and update any affected tests.",
  ]
    .filter((s) => s !== "")
    .join(" ");
  return ["<details>", "<summary>🤖 Prompt for AI Agents</summary>", "", "```", wrap(text, 100), "```", "", "</details>"];
}

/**
 * A code fence that the code inside cannot close: one backtick longer than the
 * longest run in it. A fix to a Markdown file used to end its own block early
 * and spill the rest of the comment onto the page.
 */
function fenceFor(code: string): string {
  const longest = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((r) => r.length));
  return "`".repeat(longest + 1);
}

function wrap(text: string, width: number): string {
  const words = text.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (cur.length + w.length + 1 > width && cur !== "") {
      lines.push(cur);
      cur = w;
    } else cur = cur === "" ? w : `${cur} ${w}`;
  }
  if (cur !== "") lines.push(cur);
  return lines.join("\n");
}

/** The sandbox transcript: what ran, and what it said. */
function renderProof(v: Verification): string[] {
  const rows = v.steps.map((s) => ({
    label: `[${s.step}]`,
    cmd: prettyCmd(s.cmd),
    result: s.timedOut ? "timed out" : `exit ${s.code}`,
    note: stepNote(s.step, v),
  }));
  const labelW = Math.max(...rows.map((r) => r.label.length), 0);
  const cmdW = Math.min(Math.max(...rows.map((r) => r.cmd.length), 0), 52);
  const out = [
    "<details>",
    `<summary>🔬 Execution proof: ${v.exploit ? "the exploit ran" : "the bug reproduced"} in a sealed sandbox</summary>`,
    "",
    "```text",
  ];
  for (const r of rows) {
    out.push(`${r.label.padEnd(labelW)} ${truncate(r.cmd, cmdW).padEnd(cmdW)} → ${r.result.padEnd(9)} ${r.note}`.trimEnd());
  }
  out.push("```");
  if (v.testPath) out.push("", `<sub>Reproduction: \`${v.testPath}\`. ${plain(v.reason)}</sub>`);
  out.push("", "</details>");
  return out;
}

function stepNote(step: string, v: Verification): string {
  switch (step) {
    case "install":
      return "dependencies ready";
    case "repro":
      if (!v.reproduced) return "did not reproduce";
      return v.exploit ? "exploit succeeded" : "bug reproduced";
    case "after-fix":
      if (!v.fixWorks) return "fix did not resolve it";
      return v.fixSource === "generated" ? "a corrected version resolves it" : "suggested fix resolves it";
    case "suite":
      return v.suitePasses ? "existing suite still green" : "existing suite broke";
    default:
      return "";
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 3)}...`;
}

function prettyCmd(cmd: string): string {
  return cmd.replace(/^.*?[\\/](node|python[\d.]*|go|npx)(?:\.exe)?(?=\s|$)/i, "$1");
}

/** Rewrite an inline comment as resolved, keeping the original under a fold. */
export function buildResolvedComment(
  originalBody: string,
  fingerprint: string,
  sha: string,
  ref?: ReviewLinkRef,
  how?: LedgerEntry["resolution"],
): string {
  const original = originalBody
    .replace(INLINE_MARKER, "")
    .replace(/<!--\s*cavix:inline:fp=[0-9a-f]{6,64}\s*-->/g, "")
    .trim();
  return [
    INLINE_MARKER,
    `${RESOLVED_MARKER_PREFIX}${fingerprint} -->`,
    // Not "addressed" when nobody addressed it: Cavix took this one back.
    how === "withdrawn"
      ? `_✅ Withdrawn as of ${commitLink(sha, ref)}: Cavix re-checked this and no longer stands by it_`
      : `_✅ Addressed in commit ${commitLink(sha, ref)}_`,
    "",
    "<details>",
    "<summary>Original comment</summary>",
    "",
    original,
    "",
    "</details>",
  ].join("\n");
}

// ── the review body ───────────────────────────────────────────────────────────

function renderReviewBody(
  result: ReviewResult,
  files: DiffFile[],
  inline: Finding[],
  outside: Finding[],
  nitpicks: Finding[],
  opts: PosterOptions,
  text: LineText,
): string {
  const ref = opts.ref;
  const sections = opts.sections ?? ALL_SECTIONS;
  const platform = opts.platform ?? ref?.platform ?? "github";
  const carried = opts.carried ?? [];
  const resolved = opts.resolved ?? [];
  const actionable = inline.length + outside.length;

  const head: string[] = [REVIEW_MARKER];
  const earlier =
    carried.length > 0
      ? ` ${plural(carried.length, "finding")} from earlier reviews ${carried.length === 1 ? "is" : "are"} still open, listed below.`
      : "";
  if (actionable === 0) {
    const minor = nitpicks.length > 0 ? ` ${plural(nitpicks.length, "minor note")} ${nitpicks.length === 1 ? "is" : "are"} folded below.` : "";
    head.push(
      carried.length > 0
        ? `**No new actionable comments.**${earlier}${minor}`
        : nitpicks.length > 0
          ? `**No actionable comments were generated in the recent review.**${minor}`
          : "**No actionable comments were generated in the recent review.** 🎉",
    );
  } else {
    head.push(`**Actionable comments posted: ${actionable}**`);
    if (carried.length > 0) head.push("", earlier.trim());
  }
  if (opts.ledgerKnown === false) {
    head.push(
      "",
      "> [!NOTE]",
      "> Cavix could not reach its record of earlier reviews of this pull request, so findings still open from them are not listed here and this review stands alone.",
    );
  }

  const blocking = blockingCallout(opts);
  if (blocking.length > 0) head.push("", ...blocking);

  // Each entry is one whole section, so truncation can drop them atomically.
  const sectionsOut: string[][] = [];

  const limits = renderDiffLimitations(opts.diffLimitations ?? []);
  if (limits.length > 0) sectionsOut.push(limits);

  if (outside.length > 0) {
    sectionsOut.push(
      renderFindingGroup(
        sections.inlineFindings ? "⚠️ Outside diff range comments" : "⚠️ Review comments",
        outside,
        ref,
        sections,
        text,
        true,
        sections.inlineFindings
          ? "These lines are not part of the diff, so they cannot carry an inline comment. Each one is still a finding to address."
          : "",
      ),
    );
  }

  const gate = renderPreMerge(opts.preMerge, opts.requestChanges === true);
  if (gate.length > 0) sectionsOut.push(gate);

  if (carried.length > 0) sectionsOut.push(renderCarried(carried, ref));
  if (resolved.length > 0) sectionsOut.push(renderResolved(resolved, ref, opts.delta?.toSha ?? ref?.headSha ?? ""));
  if (opts.historyRewritten) {
    sectionsOut.push([
      "> [!NOTE]",
      "> The branch was rebased or force-pushed since the last review, so nothing was marked resolved this time: the evidence for clearing a finding was measured against a history that no longer exists.",
    ]);
  }

  if (nitpicks.length > 0) sectionsOut.push(renderFindingGroup("🧹 Nitpick comments", nitpicks, ref, sections, text, false));

  const trends = renderCiTrends(opts.ciTrends ?? []);
  if (trends.length > 0) sectionsOut.push(trends);

  const impact = renderImpact(opts.impact, opts.reachableFrom ?? [], ref);
  if (impact.length > 0) sectionsOut.push(impact);

  const prompts = allPrompts(inline, outside, nitpicks);
  if (prompts.length > 0) sectionsOut.push(prompts);

  const fixable = fixCallout(inline, outside, platform);
  if (fixable.length > 0) sectionsOut.push(fixable);

  // Neither the description nor the walkthrough could be written: the summary
  // folds in here rather than vanishing.
  if (opts.includeSummary) {
    const notes = renderReleaseNotes(result);
    if (notes.length > 0) {
      sectionsOut.push(["<details>", "<summary>📝 Summary by Cavix</summary>", "", ...notes, "", "</details>"]);
    }
  }

  sectionsOut.push(renderReviewDetails(result, files, opts));

  return assemble(head, sectionsOut, footer(result, opts));
}

/**
 * Every finding of this review as ONE instruction for an AI coding agent,
 * grouped by file, so a developer can hand the whole review to their editor in
 * one paste instead of opening each comment. Each inline comment still carries
 * its own prompt; this is the review-wide one.
 */
function allPrompts(inline: Finding[], outside: Finding[], nitpicks: Finding[]): string[] {
  const groups: Array<[string, Finding[]]> = [
    ["Inline comments", inline],
    ["Outside diff range comments", outside],
    ["Nitpick comments", nitpicks],
  ];
  if (groups.every(([, list]) => list.length === 0)) return [];
  const lines: string[] = [
    "Verify each finding against the current code and only fix it if it is still there.",
  ];
  for (const [label, list] of groups) {
    if (list.length === 0) continue;
    lines.push("", `${label}:`);
    const byPath = new Map<string, Finding[]>();
    for (const f of [...list].sort((a, b) => a.line - b.line)) byPath.set(f.path, [...(byPath.get(f.path) ?? []), f]);
    for (const [path, findings] of byPath) {
      lines.push("", `In ${path}:`);
      for (const f of findings) {
        const where = f.endLine && f.endLine > f.line ? `lines ${f.line}-${f.endLine}` : `line ${f.line}`;
        const what = plain(f.body).replace(/```[\s\S]*?```/g, "").replace(/\s+/g, " ").trim();
        lines.push(wrap(`- Around ${where}: ${plain(f.title).trim().replace(/[.:;,]+$/, "")}. ${what}`, 100).replace(/\n/g, "\n  "));
        // The replacement itself, not a pointer to it: an agent handed this
        // block cannot see the inline comment the suggestion lives in.
        const fix = f.suggestion?.replace(/\n+$/, "");
        if (fix && fix.trim() !== "") {
          lines.push(`  Replace ${f.endLine && f.endLine > f.line ? "those lines" : "that line"} with:`);
          for (const l of fix.split("\n")) lines.push(`    ${l}`);
        }
      }
    }
  }
  lines.push("", "Keep unrelated behaviour unchanged and update any affected tests.");
  return [
    "<details>",
    "<summary>🤖 Prompt for all review comments with AI agents</summary>",
    "",
    fenceFor(lines.join("\n")),
    ...lines,
    fenceFor(lines.join("\n")),
    "",
    "</details>",
  ];
}

/**
 * How to get the fixes as a pull request, when there are fixes to apply and a
 * host Cavix can open one on.
 */
function fixCallout(inline: Finding[], outside: Finding[], platform: PlatformName): string[] {
  if (platform !== "github") return [];
  const fixable = [...inline, ...outside].filter((f) => f.suggestion && f.suggestion.trim() !== "");
  if (fixable.length === 0) return [];
  const proven = fixable.filter((f) => f.verification?.fixSource === "suggestion").length;
  return [
    "> [!TIP]",
    `> **Fix with Cavix:** comment \`@cavixcode fix\` and Cavix opens a draft pull request against this branch that applies ${plural(fixable.length, "suggested fix", "suggested fixes")}` +
      (proven > 0 ? `, ${proven} of them already proven in the sandbox` : "") +
      ". Nothing is merged without you.",
  ];
}

function blockingCallout(opts: PosterOptions): string[] {
  if (opts.requestChanges) {
    return ["> [!CAUTION]", `> **Changes requested.** ${blockingReason(opts)}`];
  }
  if (opts.blockUnavailable) {
    // The owner turned blocking on and this host cannot honour it. Say so, and
    // name what CAN gate a merge here, or they believe a gate exists that does not.
    return [
      "> [!WARNING]",
      `> **${blockingReason(opts)}** This workspace asked Cavix to block on that.`,
      ">",
      `> ${PLATFORM_LABEL[opts.platform ?? "github"]} has no review a bot can hold a merge with, so this is posted as an ordinary comment and nothing is gated. The \`${CHECK_NAME}\` status on the commit reports the same outcome and CAN be made required.`,
    ];
  }
  return [];
}

function blockingReason(opts: PosterOptions): string {
  const fresh = opts.blockingFindings ?? 0;
  const carried = (opts.carried ?? []).length;
  const pm = opts.preMerge;
  if (pm && pm.failed > 0) return `${plural(pm.failed, "pre-merge check")} failed.`;
  if (fresh > 0 && carried > 0) {
    return `${plural(fresh, "new finding")} and ${plural(carried, "finding")} from earlier reviews meet this workspace's blocking severity.`;
  }
  if (fresh === 0 && carried > 0) {
    return `${plural(carried, "finding")} from earlier reviews ${carried === 1 ? "is" : "are"} still open at this workspace's blocking severity.`;
  }
  return `${plural(Math.max(fresh, 1), "finding")} in this review ${fresh === 1 ? "meets" : "meet"} this workspace's blocking severity.`;
}

/**
 * A folded group of findings, one fold per file, each finding with its full
 * detail:
 *
 *   ▸ 🧹 Nitpick comments (2)
 *       ▸ src/refund.ts (2)
 *           `12-14`: **Headline.**
 *           Explanation.
 *           ▸ ♻️ Suggested change
 */
function renderFindingGroup(
  label: string,
  findings: Finding[],
  ref: ReviewLinkRef | undefined,
  sections: ReviewSections,
  text: LineText,
  withHeader: boolean,
  note = "",
): string[] {
  const byPath = new Map<string, Finding[]>();
  for (const f of findings) byPath.set(f.path, [...(byPath.get(f.path) ?? []), f]);
  const out: string[] = ["<details>", `<summary>${label} (${findings.length})</summary><blockquote>`, ""];
  if (note) out.push(`<sub>${note}</sub>`, "");
  for (const [path, list] of byPath) {
    out.push("<details>", `<summary>${escapeHtml(path)} (${list.length})</summary><blockquote>`, "");
    list.sort((a, b) => a.line - b.line).forEach((f, i) => {
      if (i > 0) out.push("", "---", "");
      out.push(`${lineLink(f, ref)}: ${headline(f)}`);
      if (withHeader) out.push("", header(f));
      const body = plain(f.body).trim();
      if (body !== "") out.push("", body);
      if (sections.proof && f.verification?.status === "VERIFIED") out.push("", ...renderProof(f.verification));
      const fix = renderFix(f, text);
      if (fix.length > 0) out.push("", ...fix);
    });
    out.push("", "</blockquote></details>", "");
  }
  out.push("</blockquote></details>");
  return out;
}

function renderCarried(carried: LedgerEntry[], ref?: ReviewLinkRef): string[] {
  const rows = [...carried].sort(
    (a, b) => SEVERITY_RANK[toSeverity(b.severity)] - SEVERITY_RANK[toSeverity(a.severity)] || a.path.localeCompare(b.path),
  );
  const out: string[] = [
    "<details open>",
    `<summary>🔁 Still open from earlier reviews (${carried.length})</summary><blockquote>`,
    "",
    "| Severity | Finding | Location | First raised |",
    "| :-- | :-- | :-- | :-- |",
  ];
  for (const e of rows.slice(0, 25)) {
    const where = locationLinkRaw(e.path, e.line, ref);
    const repeat = e.timesReported > 1 ? ` <sub>(${e.timesReported} reviews)</sub>` : "";
    out.push(
      `| ${SEVERITY_BADGE[toSeverity(e.severity)]} | ${cell(e.title)}${repeat} | ${where} | ${commitLink(e.firstSeenSha, ref)} |`,
    );
  }
  if (rows.length > 25) out.push(`| | _and ${rows.length - 25} more_ | | |`);
  out.push(
    "",
    "<sub>Raised by an earlier review and re-checked in this one: the code it points at has not been fixed. Fix it, or comment <code>@cavixcode resolve</code> to dismiss every open finding.</sub>",
    "",
    "</blockquote></details>",
  );
  return out;
}

function renderResolved(resolved: LedgerEntry[], ref: ReviewLinkRef | undefined, sha: string): string[] {
  const out: string[] = ["<details>", `<summary>✅ Resolved since the last review (${resolved.length})</summary><blockquote>`, ""];
  for (const e of resolved.slice(0, 30)) {
    const how =
      e.resolution === "reverted"
        ? "file removed"
        : e.resolution === "withdrawn"
          ? "withdrawn: Cavix re-checked it and no longer stands by it"
          : "fixed";
    out.push(`- ~~${cell(e.title)}~~ in \`${e.path}\` (${how})`);
  }
  if (resolved.length > 30) out.push(`- and ${resolved.length - 30} more`);
  if (sha) out.push("", `<sub>As of ${commitLink(sha, ref)}.</sub>`);
  out.push("", "</blockquote></details>");
  return out;
}

function renderPreMerge(pm: PreMergeResult | undefined, blocking: boolean): string[] {
  if (!pm || pm.checks.length === 0) return [];
  // "All passing" is never said when nothing ran: a skipped rule proves nothing.
  const state =
    pm.failed > 0
      ? `${plural(pm.failed, "check")} failing`
      : pm.passed === 0
        ? "No checks ran"
        : `${plural(pm.passed, "check")} passing${pm.skipped > 0 ? `, ${pm.skipped} skipped` : ""}`;
  const mark = (s: string) => (s === "pass" ? "✅" : s === "fail" ? "❌" : "⏭️");
  const out: string[] = [
    pm.failed > 0 || pm.passed === 0 ? "<details open>" : "<details>",
    `<summary>🛡️ Pre-merge checks: ${state}</summary><blockquote>`,
    "",
    "| | Rule | Result |",
    "| :--: | :-- | :-- |",
  ];
  for (const c of pm.checks) out.push(`| ${mark(c.status)} | ${cell(c.rule)} | ${cell(c.detail)} |`);
  out.push(
    "",
    `<sub>Your org's rules, compiled into deterministic checks; no model gets a vote on whether they passed. ${blocking ? "A failure blocks merge" : "Reporting only, blocking is off"}. Edit under **Review settings**.</sub>`,
    "",
    "</blockquote></details>",
  );
  return out;
}

/** CI trends, folded and plainly labelled as being about the pipeline, not this change. */
function renderCiTrends(trends: Finding[]): string[] {
  if (trends.length === 0) return [];
  const out: string[] = [
    "<details>",
    `<summary>📊 CI pipeline trends (${trends.length})</summary><blockquote>`,
    "",
    "<sub>About the default branch's pipeline, not this pull request. Not counted as review comments.</sub>",
  ];
  for (const t of trends) out.push("", `**${cell(t.title)}.**`, "", plain(t.body).trim());
  out.push("", "</blockquote></details>");
  return out;
}

function renderImpact(impact: ImpactScope | undefined, routes: readonly RouteReach[], ref?: ReviewLinkRef): string[] {
  const sites = impact?.callSites ?? [];
  const consumers = impact?.consumers ?? [];
  if (sites.length === 0 && consumers.length === 0 && routes.length === 0) return [];
  const out: string[] = ["<details>", "<summary>🧭 Impact of this change</summary><blockquote>", ""];
  if (routes.length > 0) {
    out.push("**Reachable from these HTTP entry points:**", "");
    for (const r of routes.slice(0, 6)) out.push(`- \`${r.method} ${r.route}\`${r.guarded ? "" : " (no auth check seen on the route declaration)"}`);
    out.push("");
  }
  if (sites.length > 0) {
    out.push("**Callers of the changed code:**", "");
    for (const s of sites.slice(0, 12)) out.push(`- ${fileLink(s.path, ref)}`);
    if (sites.length > 12) out.push(`- and ${sites.length - 12} more`);
    out.push("");
  }
  if (consumers.length > 0) out.push(`**Other repositories affected:** ${consumers.join(", ")}`, "");
  out.push(
    `<sub>${impact?.resolution === "exact" ? "Resolved statically from the call graph." : "Resolved by name matching in the call graph; treat as a guide, not proof."}</sub>`,
    "",
    "</blockquote></details>",
  );
  return out;
}

function renderDiffLimitations(limits: DiffLimitation[]): string[] {
  if (limits.length === 0) return [];
  const out: string[] = [
    "> [!WARNING]",
    `> **${plural(limits.length, "file")} could not be reviewed.** The host did not provide an exact diff for ${limits.length === 1 ? "it" : "them"}:`,
    ">",
  ];
  for (const l of limits.slice(0, 12)) out.push(`> - \`${l.path}\`: ${plain(l.reason)}`);
  if (limits.length > 12) out.push(`> - and ${limits.length - 12} more`);
  return out;
}

/**
 *   ▸ 📜 Review details
 *       Model, review type
 *       ▸ 📥 Commits
 *       ▸ 📒 Files selected for processing (N)
 *       ▸ 🚫 Files ignored due to path filters (N)
 *       Analysis / Verification lines
 */
function renderReviewDetails(result: ReviewResult, files: DiffFile[], opts: PosterOptions): string[] {
  const ref = opts.ref;
  const out: string[] = ["<details>", "<summary>📜 Review details</summary><blockquote>", ""];

  const facts: string[] = [];
  if (result.model) facts.push(`**Model:** ${plain(result.model)}`);
  facts.push(`**Review type:** ${opts.delta ? "Incremental (re-review of new commits)" : "Full review"}`);
  out.push(facts.join("<br>"), "");

  out.push("<details>", "<summary>📥 Commits</summary>", "");
  if (opts.delta) {
    out.push(
      `Reviewing files that changed between ${commitLink(opts.delta.fromSha, ref)} and ${commitLink(opts.delta.toSha, ref)}` +
        (opts.delta.filesReread > 0 ? ` (${plural(opts.delta.filesReread, "file")} changed in this push).` : "."),
    );
  } else if (ref?.headSha) {
    out.push(
      `Reviewing files that changed from the base of the PR${ref.baseSha ? ` (${commitLink(ref.baseSha, ref)})` : ""} to ${commitLink(ref.headSha, ref)}.`,
    );
  } else {
    out.push("Files that changed in this pull request.");
  }
  out.push("", "</details>", "");

  const reviewed = files.filter((f) => f.path !== "");
  out.push("<details>", `<summary>📒 Files selected for processing (${reviewed.length})</summary>`, "");
  for (const f of reviewed.slice(0, 100)) out.push(`* ${fileLink(f.path, f.deleted ? undefined : ref)}${f.deleted ? " (deleted)" : ""}`);
  if (reviewed.length > 100) out.push(`* and ${reviewed.length - 100} more`);
  out.push("", "</details>", "");

  const excluded = opts.excludedFiles ?? [];
  if (excluded.length > 0) {
    out.push("<details>", `<summary>🚫 Files ignored due to path filters (${excluded.length})</summary>`, "");
    for (const p of excluded.slice(0, 60)) out.push(`* \`${p}\``);
    if (excluded.length > 60) out.push(`* and ${excluded.length - 60} more`);
    out.push("", "</details>", "");
  }

  const checks: string[] = [];
  const s = opts.signals ?? {};
  if (s.agents && s.agents > 0) checks.push(`${plural(s.agents, "specialist reviewer")} plus a primary review pass`);
  if (s.tools && s.tools > 0) checks.push(`${plural(s.tools, "deterministic scanner")} on the added lines`);
  if (s.astSymbols && s.astSymbols > 0) checks.push(`a call graph over ${plural(s.astSymbols, "symbol")}`);
  if (s.ciRuns && s.ciRuns > 0) checks.push(`${plural(s.ciRuns, "CI run")} for build-time trends`);
  if (checks.length > 0) out.push(`**Analysis:** ${checks.join(", ")}.`, "");

  const verification: string[] = [];
  const verified = result.findings.filter(isVerified).length;
  if (verified > 0) verification.push(`${verified} reproduced by running the code in a sandbox`);
  if (opts.refutedCount && opts.refutedCount > 0) {
    verification.push(`${plural(opts.refutedCount, "candidate finding")} dropped after checking ${opts.refutedCount === 1 ? "it" : "them"} against the code`);
  }
  if (opts.unconfirmedCount && opts.unconfirmedCount > 0) {
    verification.push(`${plural(opts.unconfirmedCount, "candidate finding")} left out because the code could not confirm ${opts.unconfirmedCount === 1 ? "it" : "them"}`);
  }
  if (opts.suppressedCount && opts.suppressedCount > 0) {
    verification.push(`${plural(opts.suppressedCount, "finding")} suppressed after the sandbox could not reproduce ${opts.suppressedCount === 1 ? "it" : "them"}`);
  }
  if (verification.length > 0) out.push(`**Verification:** ${verification.join("; ")}.`, "");

  out.push("</blockquote></details>");
  return out;
}

function footer(result: ReviewResult, opts: PosterOptions): string {
  const parts = ["Reviewed by Cavix"];
  if (opts.ref?.headSha) parts.push(`at ${commitLink(opts.ref.headSha, opts.ref)}`);
  const links: string[] = [];
  if (opts.walkthroughUrl) links.push(`[Walkthrough](${opts.walkthroughUrl})`);
  const pr = pullUrl(opts.ref);
  if (pr) links.push(`[Pull request](${pr})`);
  const cost = result.costUsd > 0 ? ` · $${result.costUsd.toFixed(4)}` : "";
  return `<sub>${parts.join(" ")}${links.length > 0 ? ` · ${links.join(" · ")}` : ""}${cost}</sub>`;
}

/** Join sections, dropping whole optional ones if the body is too long for the host. */
function assemble(head: string[], sections: string[][], foot: string): string {
  const build = (kept: string[][], note = "") =>
    [...head, ...kept.flatMap((s) => ["", ...s]), ...(note ? ["", note] : []), "", foot].join("\n");
  let body = build(sections);
  if (body.length <= MAX_BODY) return body;
  const kept: string[][] = [];
  let dropped = 0;
  for (const section of sections) {
    if (build([...kept, section]).length + 160 > MAX_BODY) {
      dropped++;
      continue;
    }
    kept.push(section);
  }
  body = build(kept, `_${dropped} further section${dropped === 1 ? "" : "s"} omitted: this review is too large for one comment._`);
  return body;
}

// ── the check run ─────────────────────────────────────────────────────────────

export function buildCheckOutput(result: ReviewResult, diff: string, opts: PosterOptions = {}): CheckOutput {
  void diff;
  const all = [...result.findings].sort(bySeverity);
  const actionable = all.filter((f) => !isNitpick(f));
  const counts = countBySeverity(actionable);
  const worst = SEVERITY_ORDER.find((s) => counts[s] > 0);
  const verified = all.filter(isVerified).length;
  const carried = opts.carried ?? [];
  const worstLabel = worst ? SEVERITY_BADGE[worst].split(" ")[1].toLowerCase() : "info";

  const title = opts.requestChanges
    ? `Changes requested: ${blockingReason(opts)}`
    : actionable.length === 0 && carried.length > 0
      ? `Nothing new. ${plural(carried.length, "finding")} still open from earlier reviews`
      : actionable.length === 0
        ? "Review complete. No actionable issues"
        : `Review complete. ${plural(actionable.length, "actionable finding")}, highest ${worstLabel}` +
          (carried.length > 0 ? `, plus ${carried.length} still open from earlier reviews` : "") +
          (verified > 0 ? `, ${verified} verified by execution` : "");

  const lines: string[] = [];
  if (actionable.length > 0) {
    lines.push("| Severity | Count |", "| :-- | --: |");
    for (const s of SEVERITY_ORDER) if (counts[s] > 0) lines.push(`| ${SEVERITY_BADGE[s]} | ${counts[s]} |`);
    lines.push("");
    for (const f of actionable.slice(0, 10)) {
      lines.push(`- ${SEVERITY_BADGE[f.severity]} **${cell(f.title)}** (${locationLink(f, opts.ref)})`);
    }
    if (actionable.length > 10) lines.push(`- and ${actionable.length - 10} more in the review`);
    lines.push("");
  }
  const nits = all.length - actionable.length;
  if (nits > 0) lines.push(`🧹 ${plural(nits, "nitpick")} listed in the review.`, "");
  if (carried.length > 0) {
    lines.push(`🔁 **${plural(carried.length, "finding")} still open from earlier reviews.** They are listed in the review comment.`, "");
  }
  const pr = pullUrl(opts.ref);
  lines.push(
    pr
      ? `<sub>The full review is on the [pull request](${pr}), with each finding on the line at fault.</sub>`
      : "<sub>The full review is on the pull request, with each finding on the line at fault.</sub>",
  );
  return { title, summary: lines.join("\n") };
}

// ── the description block and the walkthrough comment ─────────────────────────

/**
 * Splice "Summary by Cavix" into the PR description, preserving the author's
 * text. A re-review replaces the block in place.
 */
export function buildPullDescription(
  existing: string,
  result: ReviewResult,
  diff: string,
  ref?: ReviewLinkRef,
  sections: ReviewSections = ALL_SECTIONS,
  trace?: CallTrace,
): string {
  void diff;
  void ref;
  void trace;
  const start = existing.indexOf(SUMMARY_START);
  const end = existing.indexOf(SUMMARY_END);
  const author = start !== -1 && end > start ? existing.slice(0, start) + existing.slice(end + SUMMARY_END.length) : existing;

  const notes = sections.summary ? renderReleaseNotes(result) : [];
  if (notes.length === 0) {
    // Nothing to say: take our block out rather than leave an empty heading.
    return start !== -1 && end > start ? author.replace(/\n*-{3}\n*$/, "").trimEnd() : existing;
  }
  const block = [SUMMARY_START, "## Summary by Cavix", "", ...notes, "", SUMMARY_END].join("\n");
  if (start !== -1 && end > start) {
    return existing.slice(0, start) + block + existing.slice(end + SUMMARY_END.length);
  }
  const trimmed = existing.trim();
  return trimmed === "" ? block : `${trimmed}\n\n---\n\n${block}`;
}

/**
 * Release notes: the changes the pull request brings, grouped by kind, as
 * bullets. When the model gave none, its walkthrough paragraph is split into
 * one bullet per sentence under "Changes", so the description is still a list
 * of changes and never a wall of prose or a list of files.
 */
function renderReleaseNotes(result: ReviewResult): string[] {
  const groups = result.releaseNotes ?? [];
  if (groups.length > 0) {
    const out: string[] = [];
    for (const g of groups) {
      out.push(`* **${plain(g.category)}**`);
      for (const item of g.items) out.push(`  * ${sentence(plain(item))}`);
    }
    return out;
  }
  const sentences = plain(result.summary)
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`])/)
    .filter((x) => x.trim() !== "");
  if (sentences.length === 0) return [];
  return ["* **Changes**", ...sentences.slice(0, 6).map((x) => `  * ${sentence(x)}`)];
}

/** Trimmed, single-line, ending in a full stop. */
function sentence(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

const EFFORT_LABEL = ["", "Trivial", "Simple", "Moderate", "Complex", "Very complex"];
const EFFORT_MINUTES = [0, 5, 15, 30, 60, 120];

/**
 * The sticky walkthrough comment:
 *
 *   ## Walkthrough            what the change does, in a paragraph
 *   ## Changes                files grouped by purpose, one row per group
 *   ## Sequence Diagram(s)    when there is a real flow to draw
 *   ## Estimated code review effort
 *   ## Pre-merge checks       title and description checks
 *   ▸ 🪧 Tips                 the commands
 */
export function buildWalkthroughComment(
  result: ReviewResult,
  diff: string,
  opts: PosterOptions = {},
): string {
  const files = parseUnifiedDiff(diff).filter((f) => f.path !== "");
  const sections = opts.sections ?? ALL_SECTIONS;
  const ref = opts.ref;
  const out: string[] = [WALKTHROUGH_MARKER, "## Walkthrough", ""];
  out.push(plain(result.summary).replace(/\s+/g, " ").trim() || "_No walkthrough was produced for this change._");

  if (sections.changedFiles && files.length > 0) {
    out.push("", "## Changes", "", "| Cohort / File(s) | Summary |", "| :-- | :-- |");
    for (const row of changeRows(files, result.changes ?? [], result.walkthrough ?? [])) {
      const links = row.files
        .slice(0, 8)
        .map((p) => {
          const deleted = files.find((f) => f.path === p)?.deleted === true;
          return fileLink(p, deleted ? undefined : ref);
        })
        .join("<br>");
      const more = row.files.length > 8 ? `<br><sub>and ${row.files.length - 8} more</sub>` : "";
      const label = row.label ? `**${cell(row.label)}**<br>` : "";
      out.push(`| ${label}${links}${more} | ${cell(row.summary)} |`);
    }
  }

  if (sections.sequenceDiagram) {
    const measured = renderSequenceDiagram(opts.trace);
    if (result.diagram && result.diagram.trim() !== "") {
      out.push("", "## Sequence Diagram(s)", "", "```mermaid", result.diagram.trim(), "```");
    } else if (measured.length > 0) {
      out.push("", "## Sequence Diagram(s)", "", ...measured.slice(2));
    }
  }

  if (sections.reviewEffort) {
    const effort = effortOf(result, files);
    const minutes = result.effortMinutes ?? EFFORT_MINUTES[effort];
    out.push("", "## Estimated code review effort", "", `🎯 ${effort} (${EFFORT_LABEL[effort]}) | ⏱️ ~${minutes} minutes`);
  }

  const checks = renderPrChecks(result.checks ?? []);
  if (checks.length > 0) out.push("", ...checks);

  if (opts.includeSummary) {
    const notes = renderReleaseNotes(result);
    if (notes.length > 0) out.push("", "<details>", "<summary>📝 Summary by Cavix</summary>", "", ...notes, "", "</details>");
  }

  out.push(
    "",
    "<details>",
    "<summary>🪧 Tips</summary>",
    "",
    "Mention <code>@cavixcode</code> in a comment:",
    "",
    "- <code>@cavixcode review</code> runs a fresh, full review.",
    "- <code>@cavixcode summary</code> rewrites the summary in the description.",
    "- <code>@cavixcode fix</code> opens a draft pull request that applies the suggested fixes.",
    "- <code>@cavixcode resolve</code> marks every open Cavix finding resolved.",
    "- <code>@cavixcode pause</code> / <code>resume</code> stops or restarts automatic reviews on this pull request.",
    "- <code>@cavixcode</code> followed by any question answers it about this change.",
    "",
    "</details>",
  );

  const head = ref?.headSha ? ` as of ${commitLink(ref.headSha, ref)}` : "";
  out.push("", `<sub>Walkthrough by Cavix${head}, updated on every push.</sub>`);
  return out.join("\n");
}

/** Title and description checks, passed folded and failed open. */
function renderPrChecks(checks: PrCheck[]): string[] {
  if (checks.length === 0) return [];
  const failed = checks.filter((c) => c.status === "fail");
  const passed = checks.filter((c) => c.status === "pass");
  const other = checks.filter((c) => c.status === "inconclusive");
  const table = (list: PrCheck[], status: string) => [
    "| Check name | Status | Explanation |",
    "| :-- | :-- | :-- |",
    ...list.map((c) => `| ${cell(c.name)} | ${status} | ${cell(c.explanation)} |`),
  ];
  const out: string[] = ["## Pre-merge checks", ""];
  if (failed.length > 0) {
    out.push("<details open>", `<summary>❌ Failed checks (${failed.length})</summary>`, "", ...table(failed, "⚠️ Warning"), "", "</details>", "");
  }
  if (passed.length > 0) {
    out.push("<details>", `<summary>✅ Passed checks (${passed.length})</summary>`, "", ...table(passed, "✅ Passed"), "", "</details>", "");
  }
  if (other.length > 0) {
    out.push("<details>", `<summary>⏭️ Inconclusive checks (${other.length})</summary>`, "", ...table(other, "⏭️ Inconclusive"), "", "</details>", "");
  }
  while (out[out.length - 1] === "") out.pop();
  return out;
}

interface ChangeRow {
  label: string;
  files: string[];
  summary: string;
}

/**
 * The change table's rows: the model's cohorts, restricted to files really in
 * the diff. Files the model left out are grouped by directory, so the table is
 * always complete and still reads as a handful of groups, not a file list.
 */
function changeRows(files: DiffFile[], cohorts: ChangeCohort[], walkthrough: FileChange[]): ChangeRow[] {
  const inDiff = new Set(files.map((f) => f.path));
  const covered = new Set<string>();
  const rows: ChangeRow[] = [];
  for (const c of cohorts) {
    const real = c.files.filter((p) => inDiff.has(p) && !covered.has(p));
    if (real.length === 0) continue;
    for (const p of real) covered.add(p);
    rows.push({ label: c.label, files: real, summary: c.summary });
  }

  const described = new Map(walkthrough.map((w) => [w.path, w.summary]));
  const byDir = new Map<string, DiffFile[]>();
  for (const f of files) {
    if (covered.has(f.path)) continue;
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    byDir.set(dir, [...(byDir.get(dir) ?? []), f]);
  }
  for (const [dir, group] of byDir) {
    if (group.length === 1) {
      const f = group[0];
      rows.push({ label: "", files: [f.path], summary: f.deleted ? "File removed." : described.get(f.path) ?? describeFromDiff(f) });
      continue;
    }
    const summaries = [
      ...new Set(group.map((f) => (f.deleted ? "Removes obsolete files." : sentence(described.get(f.path) ?? describeFromDiff(f))))),
    ];
    rows.push({
      label: dir === "" ? "Repository root" : dir,
      files: group.map((f) => f.path),
      summary: summaries.slice(0, 3).join(" ") + (summaries.length > 3 ? ` And ${summaries.length - 3} more changes.` : ""),
    });
  }
  if (rows.length <= MAX_COHORT_ROWS) return rows;
  // Folded together, never cut off: a file missing from this table reads as one
  // the review did not see.
  const rest = rows.slice(MAX_COHORT_ROWS - 1);
  return [
    ...rows.slice(0, MAX_COHORT_ROWS - 1),
    { label: "Everything else", files: rest.flatMap((r) => r.files), summary: `Smaller changes across ${rest.length} more areas.` },
  ];
}

function describeFromDiff(f: DiffFile): string {
  if (f.deleted) return "File removed.";
  const contexts = [...new Set(f.hunks.map((h) => h.header.trim()).filter((h) => h !== ""))];
  if (contexts.length === 0) return f.renamedFrom ? `Renamed from \`${f.renamedFrom}\`.` : "Changed.";
  const shown = contexts.slice(0, 2).map((c) => `\`${c}\``).join(", ");
  return contexts.length > 2 ? `Changes in ${shown} and ${contexts.length - 2} more places.` : `Changes in ${shown}.`;
}

function effortOf(result: ReviewResult, files: DiffFile[]): number {
  if (result.effort && result.effort >= 1 && result.effort <= 5) return result.effort;
  let changed = 0;
  for (const f of files) for (const h of f.hunks) for (const l of h.lines) if (l.kind !== "context") changed++;
  if (changed <= 20 && files.length <= 2) return 1;
  if (changed <= 80) return 2;
  if (changed <= 250) return 3;
  if (changed <= 800) return 4;
  return 5;
}

// ── links ─────────────────────────────────────────────────────────────────────

function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const c: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

function toSeverity(s: string): Severity {
  return s === "critical" || s === "high" || s === "medium" || s === "low" || s === "info" ? s : "info";
}

function lineLabel(line: number, endLine?: number): string {
  return endLine !== undefined && endLine > line ? `${line}-${endLine}` : String(line);
}

function lineLink(f: Finding, ref?: ReviewLinkRef): string {
  const label = `\`${lineLabel(f.line, f.endLine)}\``;
  const url = blobUrl(f.path, ref);
  return url ? `[${label}](${url}${lineFragment(f.line, f.endLine, ref?.platform)})` : label;
}

function locationLink(f: Finding, ref?: ReviewLinkRef): string {
  return locationLinkRaw(f.path, f.line, ref, f.endLine);
}

function locationLinkRaw(path: string, line: number, ref?: ReviewLinkRef, endLine?: number): string {
  const label = line > 0 ? `\`${path}:${lineLabel(line, endLine)}\`` : `\`${path}\``;
  const url = blobUrl(path, ref);
  if (!url) return label;
  return line > 0 ? `[${label}](${url}${lineFragment(line, endLine, ref?.platform)})` : `[${label}](${url})`;
}

function lineFragment(line: number, endLine: number | undefined, platform: PlatformName = "github"): string {
  const end = endLine !== undefined && endLine > line ? endLine : undefined;
  switch (platform) {
    case "gitlab":
      return end ? `#L${line}-${end}` : `#L${line}`;
    case "bitbucket":
      return end ? `#lines-${line}:${end}` : `#lines-${line}`;
    case "bitbucket-server":
      return end ? `#${line}-${end}` : `#${line}`;
    case "azure-devops":
      return end ? `&line=${line}&lineEnd=${end}&lineStartColumn=1&lineEndColumn=1` : `&line=${line}`;
    default:
      return end ? `#L${line}-L${end}` : `#L${line}`;
  }
}

function fileLink(path: string, ref?: ReviewLinkRef): string {
  const url = blobUrl(path, ref);
  return url ? `[\`${path}\`](${url})` : `\`${path}\``;
}

/** A permalink to the file at the head commit, or "" when one cannot be built. */
function blobUrl(path: string, ref?: ReviewLinkRef): string {
  if (!ref || !ref.owner || !ref.repo || !ref.headSha) return "";
  const host = (ref.host ?? "https://github.com").replace(/\/+$/, "");
  if (host === "") return "";
  const repo = `${host}/${ref.owner}/${ref.repo}`;
  // Per segment, and brackets too: `app/(shop)/[id]/page.tsx` is an ordinary path
  // whose closing bracket would otherwise end the Markdown link.
  const file = path.split("/").map((s) => encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29")).join("/");
  switch (ref.platform ?? "github") {
    case "gitlab":
      return `${repo}/-/blob/${ref.headSha}/${file}`;
    case "bitbucket":
      return `${repo}/src/${ref.headSha}/${file}`;
    case "bitbucket-server":
      return `${host}/${bitbucketScope(ref.owner)}/repos/${ref.repo}/browse/${file}?at=${ref.headSha}`;
    case "azure-devops":
      return `${host}/${ref.owner}/_git/${ref.repo}?path=/${file}&version=GC${ref.headSha}`;
    default:
      return `${repo}/blob/${ref.headSha}/${file}`;
  }
}

/** Data Center keeps a personal project ("~ada") under /users, not /projects. */
function bitbucketScope(owner: string): string {
  return owner.startsWith("~") ? `users/${owner.slice(1)}` : `projects/${owner}`;
}

/** The pull request itself, on its host, or "" when it cannot be named. */
export function pullUrl(ref?: ReviewLinkRef): string {
  if (!ref || !ref.owner || !ref.repo || !ref.number) return "";
  const host = (ref.host ?? "https://github.com").replace(/\/+$/, "");
  switch (ref.platform ?? "github") {
    case "gitlab":
      return `${host}/${ref.owner}/${ref.repo}/-/merge_requests/${ref.number}`;
    case "bitbucket":
      return `${host}/${ref.owner}/${ref.repo}/pull-requests/${ref.number}`;
    case "bitbucket-server":
      return `${host}/${bitbucketScope(ref.owner)}/repos/${ref.repo}/pull-requests/${ref.number}`;
    case "azure-devops":
      return `${host}/${ref.owner}/_git/${ref.repo}/pullrequest/${ref.number}`;
    default:
      return `${host}/${ref.owner}/${ref.repo}/pull/${ref.number}`;
  }
}

/** A commit, linked where the host's commit URL is known. */
function commitLink(sha: string, ref?: ReviewLinkRef): string {
  const short = `\`${shortSha(sha)}\``;
  if (!sha || !ref || !ref.owner || !ref.repo) return short;
  const host = (ref.host ?? "https://github.com").replace(/\/+$/, "");
  switch (ref.platform ?? "github") {
    case "github":
      return `[${short}](${host}/${ref.owner}/${ref.repo}/commit/${sha})`;
    case "gitlab":
      return `[${short}](${host}/${ref.owner}/${ref.repo}/-/commit/${sha})`;
    case "bitbucket":
      return `[${short}](${host}/${ref.owner}/${ref.repo}/commits/${sha})`;
    default:
      return short;
  }
}

function shortSha(sha: string): string {
  return (sha ?? "").slice(0, 7);
}

const LANGUAGES: Record<string, string> = {
  ts: "ts", tsx: "tsx", mts: "ts", cts: "ts", js: "js", jsx: "jsx", mjs: "js", cjs: "js",
  go: "go", py: "python", rb: "ruby", java: "java", kt: "kotlin", rs: "rust", c: "c", h: "c",
  cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", php: "php", swift: "swift", scala: "scala",
  ex: "elixir", exs: "elixir", dart: "dart", lua: "lua", sh: "bash", bash: "bash", zsh: "bash",
  ps1: "powershell", sql: "sql", yaml: "yaml", yml: "yaml", json: "json", toml: "toml", tf: "hcl",
  proto: "protobuf", graphql: "graphql", html: "html", css: "css", scss: "scss", vue: "vue",
  svelte: "svelte", md: "markdown",
};

function fenceLang(path: string): string {
  const base = path.split("/").pop() ?? "";
  if (/^dockerfile$/i.test(base)) return "dockerfile";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? LANGUAGES[base.slice(dot + 1).toLowerCase()] ?? "" : "";
}

/**
 * House punctuation, applied to every string Cavix posts that it did not write
 * itself: em and en dashes, smart quotes and ellipses become plain ASCII, and
 * any emoji the model added is removed. The markers on the page are Cavix's
 * own, used the same way everywhere; a model sprinkling its own would make
 * every comment look different and read like noise.
 */
export function plain(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}\uFE0F?\s?/gu, "")
    .replace(/\uFE0F/g, "")
    .replace(/(\w)[—–](\w)/g, "$1-$2")
    .replace(/\s+[—–]\s+/g, ", ")
    .replace(/\s*[—–]\s*/g, " ")
    .replace(/−/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, "...")
    .replace(/,\s*,/g, ",")
    .replace(/\s+,/g, ",");
}

/** Make free text safe inside a markdown table cell. */
function cell(text: string): string {
  return plain(text).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function plural(n: number, noun: string, many?: string): string {
  return `${n} ${n === 1 ? noun : many ?? `${noun}s`}`;
}
