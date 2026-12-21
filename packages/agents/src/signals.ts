import { parseUnifiedDiff, type DiffFile } from "@cavix/core";

// What the WORK looks like, so routing can be about the change rather than only
// about which agent is asking.
//
// The tier map alone routes on the worker: a security agent is always frontier,
// a standards agent is always cheap, whatever they are looking at. That is the
// wrong axis to spend money on. Most diffs are boring in every category, and a
// few are dangerous in categories nobody marked as expensive: a one-line change
// to a function with two hundred callers deserves more thought than a rewrite of
// a file nothing imports.

export interface DiffSignals {
  /** More than one file changed, so a claim can span files. */
  crossFile: boolean;
  /** Call sites the change can reach, when the graph was available. */
  callerCount: number;
  /** A path the org marked sensitive, or one that looks like it. */
  sensitivePath: boolean;
  /** Async, locking, or shared mutable state in the changed lines. */
  concurrency: boolean;
  /** An exported signature changed, so callers elsewhere may now be wrong. */
  apiSurfaceChange: boolean;
  /** Deterministic tools already flagged something here. */
  toolHits: number;
  /** Changed lines, added and removed. */
  changedLines: number;
  /** Files in the change. */
  fileCount: number;
}

export const NO_SIGNALS: DiffSignals = {
  crossFile: false,
  callerCount: 0,
  sensitivePath: false,
  concurrency: false,
  apiSurfaceChange: false,
  toolHits: 0,
  changedLines: 0,
  fileCount: 0,
};

/**
 * Paths that carry authentication, secrets, payment or persistence.
 *
 * Deliberately broad. A false positive here costs a few frontier tokens; a false
 * negative routes an auth change to the cheapest model on the shelf.
 */
const SENSITIVE_PATH =
  /(^|\/)(auth|authz|authn|login|session|token|secret|crypto|password|payment|billing|charge|refund|admin|permission|role|acl|migration|schema)s?[./_-]/i;

/** Enough to say "this code coordinates", which is where the subtle bugs live. */
const CONCURRENCY = /\b(?:(?:async|await|Promise\.(?:all|race|allSettled|any)|goroutine|go func|mutex|atomic|channel|setTimeout|setInterval|worker|thread|transaction|FOR UPDATE)\b|R?Lock\(|BEGIN;)/i;

/** A changed line that alters something other files can call. */
const EXPORTED_SIGNATURE =
  /^\s*(export\s+(default\s+)?(abstract\s+)?(async\s+)?(function|class|const|interface|type|enum)|public\s+[\w<>[\],.\s]*\w\s*\(|func\s+(\([^)]*\)\s*)?[A-Z]|(async\s+)?def\s+\w+\s*\(|pub\s+(async\s+)?fn)/;

export interface SignalInput {
  diff: string;
  /** Blast radius from the AST graph, when Stage 4 ran. */
  callerCount?: number;
  /** Findings the deterministic stage already produced. */
  toolHits?: number;
  /** Extra globs the workspace marked sensitive. */
  sensitiveGlobs?: string[];
}

/**
 * Read the signals off a diff.
 *
 * Everything here is computed from the change itself, so it costs no tokens and
 * cannot disagree with what the reviewer will be shown.
 */
export function signalsFor(input: SignalInput): DiffSignals {
  const files = parseUnifiedDiff(input.diff);
  const changedLines = files.reduce(
    (n, f) => n + f.hunks.reduce((m, h) => m + h.lines.filter((l) => l.kind !== "context").length, 0),
    0,
  );

  const extra = (input.sensitiveGlobs ?? []).map(globToRegExp);
  const sensitivePath = files.some(
    (f) => SENSITIVE_PATH.test(`/${f.path}`) || extra.some((re) => re.test(normalisePath(f.path))),
  );

  return {
    crossFile: files.length > 1,
    callerCount: input.callerCount ?? 0,
    sensitivePath,
    concurrency: files.some(hasConcurrency),
    apiSurfaceChange: files.some(changesExportedSignature),
    toolHits: input.toolHits ?? 0,
    changedLines,
    fileCount: files.length,
  };
}

function addedAndRemoved(f: DiffFile): string[] {
  const out: string[] = [];
  for (const h of f.hunks) for (const l of h.lines) if (l.kind !== "context") out.push(l.content);
  return out;
}

function hasConcurrency(f: DiffFile): boolean {
  return addedAndRemoved(f).some((line) => CONCURRENCY.test(line));
}

function changesExportedSignature(f: DiffFile): boolean {
  return addedAndRemoved(f).some((line) => EXPORTED_SIGNATURE.test(line));
}

function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Minimal glob support: `*` within a segment, `**` across segments.
 *
 * The subtle case is that `**` means ZERO or more directories, so
 * `src/**` + `/auth/*.ts` has to match `src/auth/token.ts` as well as
 * `src/a/b/auth/token.ts`. Treating it as one or more makes a workspace's own
 * sensitive-path glob silently match nothing, and a glob that matches nothing is
 * indistinguishable from one nobody configured: the change then routes to the
 * cheapest model on the shelf and no one finds out.
 */
function globToRegExp(glob: string): RegExp {
  // Placeholders that cannot occur in a path, so the three passes below cannot
  // trip over each other's output.
  const DIRS = "\u0001";
  const ANY = "\u0002";
  const escaped = normalisePath(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped
    .replace(/\*\*\//g, DIRS)
    .replace(/\*\*/g, ANY)
    .replace(/\*/g, "[^/]*")
    .split(DIRS)
    .join("(?:[^/]*/)*")
    .split(ANY)
    .join(".*");
  return new RegExp(`^${body}$`, "i");
}
