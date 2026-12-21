import { test } from "node:test";
import assert from "node:assert/strict";
import { addedLines, numberLines, parseUnifiedDiff, renderDiffForModel } from "@cavix/core";

// The diff a model reads, and the parser underneath every line number Cavix posts.

test("a removed line that starts with '-- ' is hunk content, not a file header", () => {
  // Deleting an SQL comment ("-- note") arrives as "--- note". Read as a file
  // header, it renamed the file and shifted every line number after it.
  const diff = [
    "diff --git a/q.sql b/q.sql",
    "--- a/q.sql",
    "+++ b/q.sql",
    "@@ -1,3 +1,3 @@",
    " SELECT 1;",
    "--- old note",
    "+-- new note",
    " SELECT 2;",
    "",
  ].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, "q.sql");
  assert.deepEqual(
    file.hunks[0].lines.map((l) => [l.kind, l.newLineNo ?? null]),
    [["context", 1], ["del", null], ["add", 2], ["context", 3]],
  );
});

test("an added line that starts with '++' is hunk content too", () => {
  const diff = [
    "diff --git a/c.c b/c.c",
    "--- a/c.c",
    "+++ b/c.c",
    "@@ -1,1 +1,2 @@",
    " int i;",
    "+++i;",
    "",
  ].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, "c.c");
  assert.deepEqual(addedLines(diff).get("c.c"), new Set([2]));
  assert.equal(file.hunks[0].lines[1].content, "++i;");
});

test("the model's diff carries the new-file number on every line it may cite", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -40,3 +40,4 @@ export function login",
    " const user = await find(id);",
    "-return user.name;",
    "+if (!user) return null;",
    "+return user.name;",
    " }",
    "",
  ].join("\n");
  const out = renderDiffForModel(diff);
  assert.match(out, /^## File: src\/a\.ts \(modified\)/);
  assert.match(out, /^40   \| const user = await find\(id\);$/m);
  assert.match(out, /^   - \| return user\.name;$/m, "a deleted line has no number to cite");
  assert.match(out, /^41 \+ \| if \(!user\) return null;$/m);
  assert.match(out, /^43   \| }$/m);
});

test("a file past the budget is named, never silently dropped", () => {
  const one = (p: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1,1 +1,2 @@\n x\n+${"y".repeat(200)}\n`;
  const out = renderDiffForModel(one("a.ts") + one("b.ts"), 250);
  assert.match(out, /a\.ts/);
  assert.match(out, /1 more changed file\(s\) omitted for length: b\.ts/);
});

test("numberLines windows a file around a line", () => {
  const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  assert.equal(numberLines(content, { center: 10, radius: 1 }), " 9 | line 9\n10 | line 10\n11 | line 11");
});

test("maxChars bounds even a single enormous file", () => {
  const body = Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join("\n");
  const out = renderDiffForModel(`diff --git a/big.ts b/big.ts\n--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1,5000 @@\n${body}\n`, 2000);
  assert.ok(out.length < 2200, String(out.length));
  assert.match(out, /omitted for length/);
});
