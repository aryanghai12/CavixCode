import type { Evidence, Finding, Severity } from "@cavix/core";
import type { AgentSpec } from "./types.ts";

const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

export interface ParsedAgentReply {
  abstained: boolean;
  /**
   * The reply was cut off or malformed before a single finding could be read.
   * Not an abstention: the agent was saying something and nobody knows what.
   */
  unreadable?: boolean;
  findings: Finding[];
}

// Parse one agent's JSON reply into findings tagged with the agent + evidence.
// Never throws inside the parallel ensemble; a reply that could not be read says so.
export function parseAgentReply(text: string, spec: AgentSpec): ParsedAgentReply {
  const json = extractJsonObject(text);
  // Truncated, or one bad escape in one finding: keep every finding that can
  // still be read rather than losing the lot.
  const salvage = (): ParsedAgentReply => {
    const findings = salvageArrayObjects(text, "findings")
      .map((f) => coerce(f, spec))
      .filter((f): f is Finding => f !== null);
    if (findings.length > 0) return { abstained: false, findings };
    // Prose with no JSON in it ("No issues found.") is an abstention. JSON that
    // was started and cannot be read is not.
    return text.includes("{") ? { abstained: false, unreadable: true, findings } : { abstained: true, findings };
  };
  if (!json) return salvage();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return salvage();
  }
  if (typeof raw !== "object" || raw === null) return { abstained: true, findings: [] };
  const obj = raw as Record<string, unknown>;
  const findingsRaw = Array.isArray(obj.findings) ? obj.findings : [];
  const findings: Finding[] = [];
  for (const f of findingsRaw) {
    const parsed = coerce(f, spec);
    if (parsed) findings.push(parsed);
  }
  const abstained = obj.abstain === true || findings.length === 0;
  return { abstained, findings };
}

function coerce(value: unknown, spec: AgentSpec): Finding | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const path = typeof v.path === "string" ? v.path : "";
  const line = typeof v.line === "number" ? Math.trunc(v.line) : NaN;
  const title = typeof v.title === "string" ? v.title : "";
  if (!path || !Number.isFinite(line) || line < 1 || !title) return null;
  const severity: Severity = VALID_SEVERITIES.has(String(v.severity)) ? (v.severity as Severity) : "info";
  const endLine = typeof v.endLine === "number" ? Math.trunc(v.endLine) : NaN;
  return {
    path: path.replace(/^[ab]\//, "").replace(/^\.\//, ""),
    line,
    ...(Number.isFinite(endLine) && endLine > line && endLine - line <= 80 ? { endLine } : {}),
    severity,
    category: typeof v.category === "string" ? v.category : spec.category,
    title,
    body: typeof v.body === "string" ? v.body : "",
    suggestion: cleanSuggestion(v.suggestion),
    source: "llm",
    agent: spec.id,
    confidence: typeof v.confidence === "number" ? clamp01(v.confidence) : 0.5,
    evidence: coerceEvidence(v.evidence),
  };
}

function coerceEvidence(value: unknown): Evidence[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Evidence[] = [];
  for (const e of value) {
    if (typeof e !== "object" || e === null) continue;
    const ev = e as Record<string, unknown>;
    if (typeof ev.path !== "string") continue;
    out.push({
      path: ev.path,
      line: typeof ev.line === "number" ? Math.trunc(ev.line) : undefined,
      note: typeof ev.note === "string" ? ev.note : undefined,
      snippet: typeof ev.snippet === "string" ? ev.snippet : undefined,
    });
  }
  return out.length ? out : undefined;
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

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

/**
 * A suggestion as the poster can use it: the bare replacement text.
 *
 * Models wrap it in a fence, prefix it with line numbers copied from the
 * prompt, or send a diff. Any of those posted as a GitHub suggestion replaces
 * the user's code with garbage on one click, so they are stripped here, and a
 * suggestion that still looks like a diff is dropped rather than trusted.
 */
export function cleanSuggestion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let s = value.replace(/\r\n/g, "\n");
  const fence = /^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$/.exec(s);
  if (fence) s = fence[1];
  const lines = s.split("\n");
  // "  12 + | code" or "12 | code": the prefixes this prompt itself prints.
  if (lines.length > 0 && lines.every((l) => l.trim() === "" || /^\s*\d+\s*[+ -]?\s*\|\s?/.test(l))) {
    s = lines.map((l) => l.replace(/^\s*\d+\s*[+ -]?\s*\|\s?/, "")).join("\n");
  }
  if (/^(?:@@|\+\+\+|---)/m.test(s)) return undefined;
  if (s.trim() === "") return undefined;
  return s.replace(/\n+$/, "");
}

/**
 * The complete objects inside a top-level array, from a reply that may have
 * been cut off mid-way (the model hit its output limit).
 *
 * A truncated reply is not valid JSON, and treating it as "no findings" is how
 * a long review used to come back clean: the findings were there, the closing
 * brace was not. Every object that closed before the cut is recovered.
 */
export function salvageArrayObjects(text: string, key: string): unknown[] {
  const at = text.search(new RegExp(`"${key}"\\s*:\\s*\\[`));
  if (at === -1) return [];
  let i = text.indexOf("[", at) + 1;
  const out: unknown[] = [];
  while (i < text.length) {
    const start = text.indexOf("{", i);
    if (start === -1) break;
    // Stop at the array's own closing bracket.
    const close = text.indexOf("]", i);
    if (close !== -1 && close < start && !/^[\s,]*$/.test(text.slice(i, close))) break;
    if (close !== -1 && close < start) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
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
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break; // the cut fell inside this object
    try {
      out.push(JSON.parse(text.slice(start, end + 1)));
    } catch {
      /* a malformed object is skipped, not fatal */
    }
    i = end + 1;
  }
  return out;
}
