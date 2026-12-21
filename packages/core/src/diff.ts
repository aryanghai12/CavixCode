// A small, dependency-free unified-diff parser. Two consumers need it:
//   - the orchestrator, to know which (path,line) pairs are valid inline-comment
//     targets (GitHub only accepts comments on lines that appear in the diff);
//   - the eval harness, to map gold-labeled issues onto diff lines for scoring.
//
// It tracks the NEW-file line number for every added/context line, which is the
// coordinate GitHub uses for review comments on the head commit.

export type DiffLineKind = "add" | "del" | "context";

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  /** New-file line number for "add" and "context" lines; undefined for "del". */
  newLineNo?: number;
}

export interface DiffHunk {
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  /** Path in the new tree (b/...), or the old path for pure deletions. */
  path: string;
  /** True if the new side is /dev/null (file deleted). */
  deleted: boolean;
  /** True when the old side did not exist. Absent when the diff does not say. */
  added?: boolean;
  hunks: DiffHunk[];
  /**
   * The path this file had before, when git detected a rename.
   *
   * Absent on every ordinary change, which is why it is optional: reading it
   * costs nothing and every existing consumer is unaffected. It exists because
   * a rename that is not recognised as one is a catastrophe for anything
   * tracking findings across reviews. The old path vanishes from the diff and
   * the new path has never been seen, so every finding in the file is
   * simultaneously reported as fixed and re-raised as new, and the review
   * claims credit for four fixes that did not happen.
   */
  renamedFrom?: string;
  /**
   * git's rename similarity, 0-100, when it reported one.
   *
   * Below git's own 50% threshold git does not call it a rename at all, so
   * anything here is at least that. Consumers may set a higher bar: a file at
   * 55% similarity was effectively rewritten, and carrying findings across a
   * rewrite is worse than losing them.
   */
  similarity?: number;
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\n]*)$/;
const RENAME_FROM_RE = /^rename from (.+)$/;
const RENAME_TO_RE = /^rename to (.+)$/;
const SIMILARITY_RE = /^similarity index (\d+)%$/;

/** parseUnifiedDiff parses `git diff` unified output into structured files. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = diff.split("\n");
  let current: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let newLineNo = 0;
  // Lines still owed to the current hunk, per side. While either is positive a
  // line is hunk CONTENT, whatever it starts with: a removed SQL comment
  // ("-- note") arrives as "--- note" and an added "++i" as "+++i", and reading
  // those as file headers silently shifted every line number after them.
  let oldRemaining = 0;
  let newRemaining = 0;
  /**
   * The `--- a/...` side of the file currently being parsed.
   *
   * Kept because a DELETED file has no new side to take a path from: git writes
   * `+++ /dev/null`, so reading only the `+++` line left `path` empty. Everything
   * downstream that names a file then had nothing to print, and `subsystem("")`
   * counted every deletion as a change at the repository root.
   */
  let oldPath = "";

  const flushFile = () => {
    if (current) files.push(current);
  };

  for (const raw of lines) {
    if (hunk && current && (oldRemaining > 0 || newRemaining > 0)) {
      if (raw.startsWith("+")) {
        hunk.lines.push({ kind: "add", content: raw.slice(1), newLineNo });
        newLineNo++;
        newRemaining--;
        continue;
      }
      if (raw.startsWith("-")) {
        hunk.lines.push({ kind: "del", content: raw.slice(1) });
        oldRemaining--;
        continue;
      }
      if (raw.startsWith(" ") || raw === "") {
        // An empty line inside a hunk is a context line whose leading space
        // was stripped by whatever carried the diff (some hosts trim it).
        hunk.lines.push({ kind: "context", content: raw.slice(1), newLineNo });
        newLineNo++;
        oldRemaining--;
        newRemaining--;
        continue;
      }
      if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
      // Anything else ends the hunk early (a malformed count); fall through.
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (raw.startsWith("diff --git")) {
      flushFile();
      // The header names the file even when nothing else will: a binary file, a
      // mode change or an empty file has no `---`/`+++` pair, and reading only
      // those lines made such a file vanish from the review without a word.
      current = { path: pathFromHeader(raw), deleted: false, hunks: [] };
      hunk = null;
      oldPath = "";
      continue;
    }
    // Rename metadata sits between the `diff --git` line and the `---`/`+++`
    // pair, and for a PURE rename (no content change) those two lines are the
    // only record of the file: git emits no `---`, no `+++` and no hunks at all.
    // Reading them here is what makes such a file visible downstream instead of
    // being filtered out as a nameless entry.
    if (current && !hunk) {
      if (raw.startsWith("new file mode")) {
        current.added = true;
        continue;
      }
      if (raw.startsWith("deleted file mode")) {
        current.deleted = true;
        continue;
      }
      const sim = SIMILARITY_RE.exec(raw);
      if (sim) {
        current.similarity = parseInt(sim[1], 10);
        continue;
      }
      const from = RENAME_FROM_RE.exec(raw);
      if (from) {
        current.renamedFrom = unquotePath(from[1].trim());
        oldPath = current.renamedFrom;
        continue;
      }
      const to = RENAME_TO_RE.exec(raw);
      if (to) {
        current.path = unquotePath(to[1].trim());
        continue;
      }
    }
    if (raw.startsWith("--- ")) {
      if (!current) current = { path: "", deleted: false, hunks: [] };
      const p = raw.slice(4).trim().split("\t")[0];
      oldPath = p === "/dev/null" ? "" : stripPrefix(unquotePath(p));
      if (p === "/dev/null") current.added = true;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      if (!current) current = { path: "", deleted: false, hunks: [] };
      const p = raw.slice(4).trim().split("\t")[0];
      if (p === "/dev/null") {
        current.deleted = true;
        // A deletion is still a change to a named file, and the name is the only
        // one it has left.
        if (oldPath !== "") current.path = oldPath;
      } else {
        current.path = stripPrefix(unquotePath(p));
      }
      continue;
    }
    const m = HUNK_RE.exec(raw);
    if (m && current) {
      newLineNo = parseInt(m[2], 10);
      oldRemaining = m[1] !== undefined ? parseInt(m[1], 10) : 1;
      newRemaining = m[3] !== undefined ? parseInt(m[3], 10) : 1;
      hunk = {
        newStart: newLineNo,
        newLines: m[3] !== undefined ? parseInt(m[3], 10) : 1,
        header: m[4] ?? "",
        lines: [],
      };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk || !current) continue;

    if (raw.startsWith("+")) {
      hunk.lines.push({ kind: "add", content: raw.slice(1), newLineNo });
      newLineNo++;
    } else if (raw.startsWith("-")) {
      hunk.lines.push({ kind: "del", content: raw.slice(1) });
      // deletions do not advance the new-file line counter
    } else if (raw.startsWith(" ")) {
      hunk.lines.push({ kind: "context", content: raw.slice(1), newLineNo });
      newLineNo++;
    } else if (raw === "\\ No newline at end of file") {
      // ignore the "no newline" marker
    }
    // any other line (e.g. "index ..", "similarity ..") is metadata → ignore
  }
  flushFile();
  return files.filter((f) => f.path !== "" || f.deleted);
}

/**
 * The path in a `diff --git a/x b/x` line, or "" when it cannot be read exactly.
 *
 * The two sides are separated by a space and paths may contain spaces, so this
 * is only unambiguous when both sides name the same file, which is every case
 * except a rename, and a rename carries its own `rename to` line.
 */
function pathFromHeader(line: string): string {
  const rest = line.slice("diff --git".length).trim();
  const quoted = /^"((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/.exec(rest);
  if (quoted) return stripPrefix(unquotePath(`"${quoted[2]}"`));
  const half = (rest.length - 1) / 2;
  if (!Number.isInteger(half) || rest[half] !== " ") return "";
  const a = stripPrefix(rest.slice(0, half));
  const b = stripPrefix(rest.slice(half + 1));
  return a === b ? b : "";
}

/**
 * Undo git's C-style path quoting.
 *
 * git writes a path with non-ASCII bytes, quotes or control characters as
 * `"b/caf\303\251.ts"`. Left alone, that literal string became the file's name,
 * so no comment could anchor to it and no source for it could ever be fetched.
 */
function unquotePath(p: string): string {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  const bytes: number[] = [];
  const s = p.slice(1, -1);
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\") {
      const octal = /^[0-7]{3}/.exec(s.slice(i + 1));
      if (octal) {
        bytes.push(parseInt(octal[0], 8));
        i += 4;
        continue;
      }
      if (s[i + 1] in simple) {
        bytes.push(simple[s[i + 1]]);
        i += 2;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    bytes.push(...new TextEncoder().encode(ch));
    i += ch.length;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripPrefix(p: string): string {
  if (p.startsWith("a/") || p.startsWith("b/")) return p.slice(2);
  return p;
}

/**
 * git's own rename threshold is 50%. This one is higher on purpose.
 *
 * A file at 55% similarity was effectively rewritten, and carrying a finding
 * across a rewrite anchors it to code that no longer exists. Below this bar a
 * rename is treated as a delete plus an add, which is what it actually was.
 */
export const RENAME_SIMILARITY_FLOOR = 60;

/**
 * Old path → new path for every file git reported as a rename, above the
 * similarity floor.
 *
 * Empty on the overwhelming majority of diffs, which is why every consumer can
 * treat a non-empty map as the exceptional path and skip the work otherwise.
 */
export function renameMap(files: DiffFile[], minSimilarity = RENAME_SIMILARITY_FLOOR): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    if (!f.renamedFrom || f.renamedFrom === f.path) continue;
    // No similarity reported means git called it a rename without printing a
    // number (it does this for an exact rename, which is 100%).
    if (f.similarity !== undefined && f.similarity < minSimilarity) continue;
    out.set(f.renamedFrom, f.path);
  }
  return out;
}

/**
 * commentableLines returns, per file path, the set of new-file line numbers that
 * are ADDED in the diff — the safe set of inline-comment anchor points. We anchor
 * comments to added lines so we never comment on code the PR didn't touch.
 */
export function commentableLines(files: DiffFile[]): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const f of files) {
    if (f.deleted) continue;
    const set = new Set<number>();
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if (l.kind === "add" && l.newLineNo !== undefined) set.add(l.newLineNo);
      }
    }
    out.set(f.path, set);
  }
  return out;
}

/** Where a new-side line sits in the diff: which hunk, and whether it was added. */
export interface AnchorLine {
  hunk: number;
  added: boolean;
}

/**
 * Every line on the NEW side of a hunk, added or context, keyed by path.
 *
 * This is what an inline comment can hang on. GitHub accepts a review comment
 * on any right-side line the diff shows, not only on added lines, and a finding
 * about the guard two lines above a change belongs on that guard, not in a
 * fold at the bottom of the review labelled "outside the diff". Hosts that
 * only take added lines narrow this with `added`.
 */
export function anchorLines(files: DiffFile[]): Map<string, Map<number, AnchorLine>> {
  const out = new Map<string, Map<number, AnchorLine>>();
  for (const f of files) {
    if (f.deleted) continue;
    const lines = new Map<number, AnchorLine>();
    f.hunks.forEach((h, hunk) => {
      for (const l of h.lines) {
        if (l.newLineNo === undefined || l.kind === "del") continue;
        lines.set(l.newLineNo, { hunk, added: l.kind === "add" });
      }
    });
    out.set(f.path, lines);
  }
  return out;
}

/**
 * The diff as a MODEL should read it: one block per file, every line carrying
 * its new-file line number.
 *
 * A raw unified diff makes the model do arithmetic it is bad at. To cite line
 * 212 it has to find the hunk header, read "+198", and count added and context
 * lines down to the one it means, skipping deletions. Models get that wrong
 * often enough that findings land two or three lines off the code they are
 * about, and a comment on the wrong line reads as a false positive even when
 * the finding is right. Printing the number next to every line removes the
 * arithmetic entirely: the model copies a number it can see.
 *
 *   ## File: src/auth.ts (modified)
 *   @@ -40,6 +40,9 @@ export function login
 *     40   | const user = await find(id);
 *     41 + | if (!user) return null;
 *        - | return user.name;
 *
 * Deleted lines carry no number because they do not exist in the new file and
 * nothing may be anchored to them. `maxChars` bounds the output; files past the
 * budget are named rather than silently dropped.
 */
export function renderDiffForModel(diff: string, maxChars = 120_000): string {
  const files = parseUnifiedDiff(diff);
  const out: string[] = [];
  let used = 0;
  const omitted: string[] = [];
  for (const f of files) {
    const status = f.deleted
      ? "deleted"
      : f.renamedFrom
        ? `renamed from ${f.renamedFrom}`
        : f.added || (f.hunks.length > 0 && f.hunks.every((h) => h.lines.every((l) => l.kind === "add")))
          ? "added"
          : "modified";
    const block: string[] = [`## File: ${f.path} (${status})`];
    if (f.deleted) {
      block.push("(file deleted; nothing to anchor to)");
    } else {
      let width = 1;
      for (const h of f.hunks) width = Math.max(width, String(h.newStart + h.newLines).length);
      for (const h of f.hunks) {
        block.push(`@@ +${h.newStart},${h.newLines} @@${h.header}`);
        for (const l of h.lines) {
          const num = l.newLineNo !== undefined ? String(l.newLineNo).padStart(width) : " ".repeat(width);
          const mark = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
          block.push(`${num} ${mark} | ${l.content}`);
        }
      }
    }
    if (!f.deleted && f.hunks.length === 0) block.push("(no text changes: a binary, renamed, empty or mode-only file)");
    let text = block.join("\n");
    // One enormous file must not be exempt from the bound just for coming first:
    // the provider rejects the whole request, and the review with it.
    if (out.length === 0 && text.length > maxChars) {
      const cut = text.lastIndexOf("\n", maxChars);
      text = `${text.slice(0, cut > 0 ? cut : maxChars)}\n(rest of this file omitted for length)`;
    }
    if (used + text.length > maxChars && out.length > 0) {
      omitted.push(f.path);
      continue;
    }
    out.push(text);
    used += text.length;
  }
  if (omitted.length > 0) {
    out.push(`(${omitted.length} more changed file(s) omitted for length: ${omitted.slice(0, 20).join(", ")})`);
  }
  return out.join("\n\n");
}

/**
 * Number every line of a file the way `renderDiffForModel` numbers the diff,
 * so a model reading a full file for context cites the same coordinates.
 * `window` narrows to the lines around a centre line when given.
 */
export function numberLines(content: string, window?: { center: number; radius: number }): string {
  const lines = content.split("\n");
  let start = 1;
  let end = lines.length;
  if (window) {
    start = Math.max(1, window.center - window.radius);
    end = Math.min(lines.length, window.center + window.radius);
  }
  const width = String(end).length;
  const out: string[] = [];
  for (let i = start; i <= end; i++) out.push(`${String(i).padStart(width)} | ${lines[i - 1]}`);
  return out.join("\n");
}

/** Added-line numbers per path, for scoping tool findings to what the PR wrote. */
export function addedLines(diff: string): Map<string, Set<number>> {
  return commentableLines(parseUnifiedDiff(diff));
}
