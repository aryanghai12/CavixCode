import type { ChangeCohort, FileChange, Finding, PrCheck, ReleaseNoteGroup, Severity } from "@cavix/core";
import { cleanSuggestion, salvageArrayObjects } from "@cavix/agents";

// Parsing the model's reply into structured findings. LLMs occasionally wrap JSON
// in prose or code fences, so we extract the first balanced JSON object before
// parsing. Individual malformed findings are dropped (not fatal) so one bad entry
// can't sink an otherwise good review; a totally unparseable reply throws so the
// workflow can record it as a failure rather than silently posting nothing.

const VALID_SEVERITIES: ReadonlySet<string> = new Set([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

export interface ParsedReview {
  summary: string;
  /** Per-file walkthrough; empty when the model omitted or mangled it. */
  walkthrough: FileChange[];
  /** Review-effort estimate 1..5; undefined when the model gave none. */
  effort?: number;
  effortMinutes?: number;
  releaseNotes: ReleaseNoteGroup[];
  changes: ChangeCohort[];
  checks: PrCheck[];
  /** A validated mermaid sequenceDiagram, or "" when none was given or it was unusable. */
  diagram: string;
  findings: Finding[];
}

export function parseModelReview(text: string): ParsedReview {
  const json = extractJsonObject(text);
  let raw: unknown;
  let invalid = "";
  if (json !== null) {
    try {
      raw = JSON.parse(json);
    } catch (err) {
      // One bad escape in one finding. The rest of the reply is still readable,
      // so it goes through the same recovery as a reply that was cut off.
      invalid = (err as Error).message;
    }
  }
  if (json === null || invalid !== "") {
    // A reply cut off at the output limit has no closing brace. Recover what
    // closed before the cut rather than failing the review or, worse, reading
    // it as a clean one.
    const findings = salvageArrayObjects(text, "findings");
    const summary = /"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1];
    if (findings.length === 0 && summary === undefined) {
      throw new Error(invalid !== "" ? `model reply was not valid JSON: ${invalid}` : "model reply contained no JSON object");
    }
    raw = {
      summary: summary !== undefined ? readString(summary) : "",
      findings,
      walkthrough: salvageArrayObjects(text, "walkthrough"),
      changes: salvageArrayObjects(text, "changes"),
      releaseNotes: salvageArrayObjects(text, "releaseNotes"),
    };
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error("model reply JSON was not an object");
  }
  const obj = raw as Record<string, unknown>;
  const summary = typeof obj.summary === "string" ? obj.summary : "";
  const findingsRaw = Array.isArray(obj.findings) ? obj.findings : [];

  const findings: Finding[] = [];
  for (const f of findingsRaw) {
    const parsed = coerceFinding(f);
    if (parsed) findings.push(parsed);
  }

  // The walkthrough and effort are presentation, never load-bearing: a model that
  // skips them (or returns junk) still produces a perfectly valid review, and the
  // poster falls back to what it can derive from the diff itself.
  const walkthrough: FileChange[] = [];
  if (Array.isArray(obj.walkthrough)) {
    for (const w of obj.walkthrough) {
      const parsed = coerceFileChange(w);
      if (parsed) walkthrough.push(parsed);
    }
  }

  // A refusal is not a clean review.
  //
  // This is the single most dangerous thing this parser can get wrong. A model
  // that answers "I cannot review this pull request, please ask a specific
  // question" inside a well-formed JSON object used to sail straight through:
  // zero findings is a valid review, so Cavix posted "Clean pass. Nothing to
  // raise", stamped a green check on the pull request, and spliced the refusal
  // itself into the description as the executive summary. The reader sees a
  // reviewed, passing pull request. Nothing read a line of it.
  //
  // Throwing puts it on the failure path instead, which posts a neutral check
  // and a comment naming the cause, and the check stays neutral rather than
  // green so nothing is gated on a review that never happened.
  if (isRefusal(summary, findings.length, walkthrough.length)) {
    throw new Error(`the model declined to review this change: ${summary.trim().slice(0, 300)}`);
  }

  return {
    summary,
    walkthrough,
    effort: coerceEffort(obj.effort),
    ...(coerceMinutes(obj.effortMinutes) !== undefined ? { effortMinutes: coerceMinutes(obj.effortMinutes) } : {}),
    releaseNotes: coerceReleaseNotes(obj.releaseNotes),
    changes: coerceChanges(obj.changes),
    checks: coerceChecks(obj.checks),
    diagram: coerceDiagram(obj.sequenceDiagram ?? obj.diagram),
    findings,
  };
}

function readString(escaped: string): string {
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return escaped;
  }
}

/** The rows of `key` in a reply, whether or not the whole of it parses. */
function rowsOf(text: string, key: string, what: string): unknown[] {
  const json = extractJsonObject(text);
  if (json) {
    try {
      const v = (JSON.parse(json) as Record<string, unknown>)[key];
      return Array.isArray(v) ? v : [];
    } catch {
      /* fall through to the rows that can still be read */
    }
  }
  const rows = salvageArrayObjects(text, key);
  if (rows.length === 0) throw new Error(`${what} reply contained no JSON object`);
  return rows;
}

/**
 * Phrases a model uses when it is declining rather than reviewing.
 *
 * Anchored near the start, because a legitimate summary can easily contain
 * "cannot" in the middle of a sentence ("Callers cannot retry safely").
 */
const REFUSAL_OPENERS =
  /^\s*(?:sorry[,.]?\s*)?(?:but\s+)?(?:i|as an ai|unfortunately|it (?:is|'s) not possible)\b[^.!?]{0,80}?\b(?:cannot|can(?:'|’)?t|am unable|unable|won(?:'|’)?t be able|do not have|don(?:'|’)?t have)\b/i;

/** A direct instruction back at the user, which a review never contains. */
const ASKS_FOR_INPUT =
  /\b(?:please (?:ask|provide|specify|clarify|share)|ask a specific question|provide (?:more|the) (?:context|information|details)|specify (?:a|the) question)\b/i;

/**
 * Does this reply decline to do the job?
 *
 * Deliberately conservative: it requires the model to have produced NOTHING
 * usable, so a real review that happens to be phrased oddly is never discarded.
 * The prompt demands a walkthrough entry for every file in the diff, so a reply
 * with no findings AND no walkthrough has not reviewed anything, whatever it
 * says. Both signals must line up before this fires.
 */
export function isRefusal(summary: string, findingCount: number, walkthroughCount: number): boolean {
  if (findingCount > 0 || walkthroughCount > 0) return false;
  const text = summary.trim();
  // An empty summary with nothing else is a different failure (an empty diff, a
  // model that returned a bare skeleton) and is not this one.
  if (text === "") return false;
  return REFUSAL_OPENERS.test(text) || ASKS_FOR_INPUT.test(text);
}

function coerceFileChange(value: unknown): FileChange | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const path = typeof v.path === "string" ? v.path.trim() : "";
  const summary = typeof v.summary === "string" ? v.summary.trim() : "";
  if (!path || !summary) return null;
  return { path, summary };
}

/** Effort is a 1..5 dial; anything else is discarded rather than guessed at. */
function coerceEffort(value: unknown): number | undefined {
  const n = typeof value === "number" ? Math.round(value) : NaN;
  if (!Number.isFinite(n) || n < 1 || n > 5) return undefined;
  return n;
}

function coerceFinding(value: unknown): Finding | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;

  const path = typeof v.path === "string" ? v.path : "";
  const line = typeof v.line === "number" ? Math.trunc(v.line) : NaN;
  const title = typeof v.title === "string" ? v.title : "";
  if (!path || !Number.isFinite(line) || line < 1 || !title) return null;

  const severity: Severity = VALID_SEVERITIES.has(String(v.severity))
    ? (v.severity as Severity)
    : "info";
  const confidence =
    typeof v.confidence === "number" ? clamp01(v.confidence) : 0.5;

  const endLine = typeof v.endLine === "number" ? Math.trunc(v.endLine) : NaN;
  const suggestion = cleanSuggestion(v.suggestion);
  return {
    path: path.trim().replace(/^[ab]\//, "").replace(/^\.\//, ""),
    line,
    ...(Number.isFinite(endLine) && endLine > line && endLine - line <= 80 ? { endLine } : {}),
    severity,
    category: typeof v.category === "string" && v.category.trim() !== "" ? v.category.trim().toLowerCase() : "other",
    title: title.trim().replace(/\.$/, ""),
    body: typeof v.body === "string" ? v.body : "",
    ...(suggestion !== undefined ? { suggestion } : {}),
    source: "llm",
    confidence,
  };
}

function clamp01(n: number): number {
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

/**
 * extractJsonObject returns the first top-level {...} block in text, scanning
 * with brace-depth tracking while ignoring braces inside strings. This survives
 * the model adding "Here is the review:" preamble or ```json fences.
 */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

const RELEASE_CATEGORIES = [
  "New Features", "Bug Fixes", "Improvements", "Performance", "Security", "Refactor", "Tests", "Documentation", "Chores",
];

function coerceReleaseNotes(value: unknown): ReleaseNoteGroup[] {
  if (!Array.isArray(value)) return [];
  const byCat = new Map<string, string[]>();
  for (const g of value) {
    if (typeof g !== "object" || g === null) continue;
    const v = g as Record<string, unknown>;
    const raw = typeof v.category === "string" ? v.category.trim() : "";
    const category = RELEASE_CATEGORIES.find((c) => c.toLowerCase() === raw.toLowerCase()) ?? (raw || "Changes");
    const items = (Array.isArray(v.items) ? v.items : [])
      .filter((i): i is string => typeof i === "string" && i.trim() !== "")
      .map((i) => i.trim());
    if (items.length === 0) continue;
    byCat.set(category, [...(byCat.get(category) ?? []), ...items].slice(0, 12));
  }
  const order = (c: string) => {
    const i = RELEASE_CATEGORIES.indexOf(c);
    return i === -1 ? RELEASE_CATEGORIES.length : i;
  };
  return [...byCat.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([category, items]) => ({ category, items }));
}

function coerceChanges(value: unknown): ChangeCohort[] {
  if (!Array.isArray(value)) return [];
  const out: ChangeCohort[] = [];
  for (const c of value) {
    if (typeof c !== "object" || c === null) continue;
    const v = c as Record<string, unknown>;
    const files = (Array.isArray(v.files) ? v.files : [])
      .filter((f): f is string => typeof f === "string" && f.trim() !== "")
      .map((f) => f.trim().replace(/^[ab]\//, ""));
    const summary = typeof v.summary === "string" ? v.summary.trim() : "";
    if (files.length === 0 || summary === "") continue;
    const label = typeof v.label === "string" ? v.label.trim() : "";
    out.push({ label, files, summary });
  }
  return out;
}

function coerceMinutes(value: unknown): number | undefined {
  const n = typeof value === "number" ? Math.round(value) : NaN;
  if (!Number.isFinite(n) || n < 1 || n > 600) return undefined;
  return n;
}

/**
 * Accept a model-drawn diagram only when it is plainly a mermaid
 * sequenceDiagram of a sane size. A broken diagram renders as an error box on
 * the pull request, which is worse than no diagram.
 */
function coerceDiagram(value: unknown): string {
  if (typeof value !== "string") return "";
  let d = value.trim();
  const fence = /^```(?:mermaid)?\s*\n([\s\S]*?)\n?```$/.exec(d);
  if (fence) d = fence[1].trim();
  if (!/^sequenceDiagram\b/.test(d)) return "";
  const lines = d.split("\n");
  if (lines.length < 3 || lines.length > 60) return "";
  if (!lines.some((l) => /-+>>?|--?[x)]/.test(l))) return "";
  if (/```|<script|javascript:/i.test(d)) return "";
  return d;
}

export interface JudgeVerdict {
  id: number;
  verdict: "confirmed" | "rejected" | "uncertain";
  severity?: Severity;
  line?: number;
  reason: string;
}

/** Parse the judge's reply. Unknown or missing ids are simply absent. */
export function parseJudgeReply(text: string): JudgeVerdict[] {
  const list = rowsOf(text, "verdicts", "judge");
  const out: JudgeVerdict[] = [];
  for (const v of list) {
    if (typeof v !== "object" || v === null) continue;
    const o = v as Record<string, unknown>;
    const id = typeof o.id === "number" ? Math.trunc(o.id) : NaN;
    const verdict = String(o.verdict ?? "").toLowerCase();
    if (!Number.isFinite(id) || !["confirmed", "rejected", "uncertain"].includes(verdict)) continue;
    const severity = VALID_SEVERITIES.has(String(o.severity)) ? (o.severity as Severity) : undefined;
    const line = typeof o.line === "number" && o.line >= 1 ? Math.trunc(o.line) : undefined;
    out.push({
      id,
      verdict: verdict as JudgeVerdict["verdict"],
      ...(severity ? { severity } : {}),
      ...(line ? { line } : {}),
      reason: typeof o.reason === "string" ? o.reason.trim() : "",
    });
  }
  return out;
}

export interface ResolutionResult {
  id: number;
  status: "fixed" | "open";
  line?: number;
  reason: string;
}

export function parseResolutionReply(text: string): ResolutionResult[] {
  const list = rowsOf(text, "results", "resolution");
  const out: ResolutionResult[] = [];
  for (const v of list) {
    if (typeof v !== "object" || v === null) continue;
    const o = v as Record<string, unknown>;
    const id = typeof o.id === "number" ? Math.trunc(o.id) : NaN;
    const status = String(o.status ?? "").toLowerCase();
    if (!Number.isFinite(id) || (status !== "fixed" && status !== "open")) continue;
    const line = typeof o.line === "number" && o.line >= 1 ? Math.trunc(o.line) : undefined;
    out.push({ id, status, ...(line ? { line } : {}), reason: typeof o.reason === "string" ? o.reason.trim() : "" });
  }
  return out;
}

function coerceChecks(value: unknown): PrCheck[] {
  if (!Array.isArray(value)) return [];
  const out: PrCheck[] = [];
  for (const c of value) {
    if (typeof c !== "object" || c === null) continue;
    const v = c as Record<string, unknown>;
    const name = typeof v.name === "string" ? v.name.trim() : "";
    const status = String(v.status ?? "").toLowerCase();
    if (!name || !["pass", "fail", "inconclusive"].includes(status)) continue;
    out.push({
      name: name.slice(0, 60),
      status: status as PrCheck["status"],
      explanation: typeof v.explanation === "string" ? v.explanation.trim().slice(0, 400) : "",
    });
  }
  return out.slice(0, 6);
}
