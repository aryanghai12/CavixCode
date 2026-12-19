import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding, ReviewResult, Verification } from "@cavix/core";
import type { CallTrace } from "@cavix/analyzer";
import {
  APPROVED_MARKERS,
  buildCheckOutput,
  buildPullDescription,
  buildResolvedComment,
  buildReviewSubmission,
  buildWalkthroughComment,
  fingerprintFromComment,
  plain,
  pullUrl,
  SUMMARY_END,
  SUMMARY_START,
  WALKTHROUGH_MARKER,
} from "@cavix/orchestrator";
import { ALL_SECTIONS } from "../src/byok/reviewConfig.ts";

// What a human reads on the pull request: the "Summary by Cavix" block in the
// description, the sticky walkthrough comment, the review body and the inline
// comments. These tests pin the shape reviewers rely on.

const TRACE: CallTrace = {
  participants: ["src/auth.js", "src/db.js"],
  steps: [
    { fromPath: "src/auth.js", fromSymbol: "login", toPath: "src/db.js", toSymbol: "query", line: 12 },
    { fromPath: "src/auth.js", fromSymbol: "login", toPath: "src/db.js", toSymbol: "cacheSet", line: 11 },
  ],
  entryPoints: ["login"],
  truncated: false,
};

const DIFF = `diff --git a/src/auth.js b/src/auth.js
--- a/src/auth.js
+++ b/src/auth.js
@@ -10,3 +10,5 @@ function login(user) {
   const token = sign(user);
   cache.set(user.id, token);
+  db.query("SELECT * FROM u WHERE id = " + user.id);
+  return token;
 }
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,2 +1,3 @@ # Project
 # Project
-old line
+new line
`;

const REF = { owner: "acme", repo: "widgets", headSha: "abc1234def", number: 7 };

/** Every pictograph on the page, to hold the poster to its approved marker set. */
const PICTOGRAPHS = /\p{Extended_Pictographic}\uFE0F?/gu;

function finding(over: Partial<Finding> = {}): Finding {
  return {
    path: "src/auth.js",
    line: 12,
    severity: "high",
    category: "security",
    title: "SQL injection via string concatenation",
    body: "user.id is concatenated into SQL.",
    suggestion: '  db.query("SELECT * FROM u WHERE id = ?", [user.id]);',
    source: "llm",
    confidence: 0.92,
    ...over,
  };
}

function resultWith(...findings: Finding[]): ReviewResult {
  return {
    summary: "Adds a DB query during login.",
    model: "fake-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    costUsd: 0,
    findings,
  };
}

// ── inline comments ──────────────────────────────────────────────────────────

test("an actionable finding on an added line becomes an inline comment with kind, severity and a fix", () => {
  const built = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF });
  assert.equal(built.inlineCount, 1);
  const c = built.submission.comments[0];
  assert.equal(c.path, "src/auth.js");
  assert.equal(c.line, 12);
  assert.match(c.body, /^<!-- cavix:inline -->\n<!-- cavix:inline:fp=[0-9a-f]+ -->\n_🔒 Security_ \| _🟠 Major_\n\n\*\*SQL injection via string concatenation\.\*\*/);
  assert.match(c.body, /user\.id is concatenated into SQL\./);
  // It replaces exactly the anchored line, so the fix is one click to apply,
  // and it is shown once: not again as a diff underneath.
  assert.match(c.body, /<summary>📝 Committable suggestion<\/summary>[\s\S]*```suggestion\n  db\.query/);
  assert.doesNotMatch(c.body, /Proposed fix/, "the same fix is never on the page twice");
  assert.match(c.body, /<summary>🤖 Prompt for AI Agents<\/summary>/);
  assert.match(c.body, /In src\/auth\.js around line 12: SQL injection via string concatenation\./);
  assert.ok(fingerprintFromComment(c.body), "a later review can recognise it");
});

test("a multi-line finding anchors as a range only when both ends are anchorable", () => {
  const ranged = buildReviewSubmission(resultWith(finding({ endLine: 13 })), DIFF, { ref: REF });
  assert.equal(ranged.submission.comments[0].startLine, 12);
  assert.equal(ranged.submission.comments[0].line, 13);

  // GitHub takes any line the hunk shows, context included.
  const github = buildReviewSubmission(resultWith(finding({ line: 11, endLine: 12 })), DIFF, { ref: REF });
  assert.equal(github.submission.comments[0].startLine, 11);
  assert.equal(github.submission.comments[0].line, 12);

  // GitLab takes added lines only, so the context end of the range is dropped.
  const gitlab = buildReviewSubmission(resultWith(finding({ line: 11, endLine: 12 })), DIFF, { ref: REF, platform: "gitlab" });
  assert.equal(gitlab.submission.comments[0].startLine, undefined, "a start line the host rejects would sink the review");
  assert.equal(gitlab.submission.comments[0].line, 12);
});

test("a finding on a context line of a hunk goes inline, not to the bottom of the review", () => {
  const onGuard = finding({ line: 11, title: "Token cached before the user is checked", suggestion: undefined });
  const github = buildReviewSubmission(resultWith(onGuard), DIFF, { ref: REF });
  assert.equal(github.inlineCount, 1);
  assert.equal(github.submission.comments[0].line, 11, "on the line at fault");
  assert.doesNotMatch(github.submission.body, /Outside diff range/);

  // A host that only takes added lines gets it on the nearest added line of the same hunk.
  const bitbucket = buildReviewSubmission(resultWith(onGuard), DIFF, { ref: { ...REF, platform: "bitbucket" }, platform: "bitbucket" });
  assert.equal(bitbucket.inlineCount, 1);
  assert.equal(bitbucket.submission.comments[0].line, 12);
});

test("a range spanning two hunks is never sent as one comment", () => {
  const twoHunks = `diff --git a/src/a.js b/src/a.js
--- a/src/a.js
+++ b/src/a.js
@@ -1,2 +1,3 @@
 one
+two
 three
@@ -20,2 +21,3 @@
 twenty
+twenty-one
 twenty-two
`;
  const built = buildReviewSubmission(resultWith(finding({ path: "src/a.js", line: 2, endLine: 22, suggestion: undefined })), twoHunks, { ref: REF });
  assert.equal(built.submission.comments[0].startLine, undefined);
  assert.equal(built.submission.comments[0].line, 2);
});

test("a one-click suggestion is offered only when it replaces exactly the lines it was written for", () => {
  // The finding spans 11-12 but GitLab can only anchor 12, so a suggestion
  // button would paste two lines of fix over one line of code.
  const built = buildReviewSubmission(resultWith(finding({ line: 11, endLine: 12 })), DIFF, { ref: REF, platform: "gitlab" });
  const body = built.submission.comments[0].body;
  assert.doesNotMatch(body, /```suggestion/);
  assert.match(body, /<summary>🐛 Proposed fix<\/summary>\n\n```diff\n-  cache\.set/);
});

test("hosts without one-click suggestions get the fix as code, never a broken button", () => {
  const built = buildReviewSubmission(resultWith(finding()), DIFF, { ref: { ...REF, platform: "bitbucket" }, platform: "bitbucket" });
  assert.doesNotMatch(built.submission.comments[0].body, /```suggestion/);
  assert.match(built.submission.comments[0].body, /🐛 Proposed fix/);
});

test("nitpicks are listed in the review body, not posted inline", () => {
  const nit = finding({ line: 13, severity: "low", category: "maintainability", title: "Return value is unused", suggestion: undefined });
  const built = buildReviewSubmission(resultWith(finding(), nit), DIFF, { ref: REF });
  assert.equal(built.inlineCount, 1, "only the actionable finding goes inline");
  assert.equal(built.nitpickCount, 1);
  assert.match(built.submission.body, /\*\*Actionable comments posted: 1\*\*/);
  assert.match(built.submission.body, /<summary>🧹 Nitpick comments \(1\)<\/summary>/);
  assert.match(built.submission.body, /Return value is unused/);
});

test("a finding that cannot be anchored keeps its full detail under 'Outside diff range'", () => {
  const off = finding({ line: 999, body: "The full explanation, not just a title." });
  const built = buildReviewSubmission(resultWith(off), DIFF, { ref: REF });
  assert.equal(built.inlineCount, 0);
  assert.equal(built.actionableCount, 1);
  const body = built.submission.body;
  assert.match(body, /\*\*Actionable comments posted: 1\*\*/);
  assert.match(body, /<summary>⚠️ Outside diff range comments \(1\)<\/summary>/);
  assert.match(body, /These lines are not part of the diff, so they cannot carry an inline comment\./);

  assert.match(body, /The full explanation, not just a title\./);
  assert.match(body, /\[`999`\]\(https:\/\/github\.com\/acme\/widgets\/blob\/abc1234def\/src\/auth\.js#L999\)/);
});

test("findings posted inline are not repeated in a table in the review body", () => {
  const minor = finding({ line: 13, severity: "medium", category: "correctness", title: "Return value dropped", suggestion: undefined });
  const body = buildReviewSubmission(resultWith(minor, finding()), DIFF, { ref: REF }).submission.body;
  assert.doesNotMatch(body, /\| Severity \| Finding \|/);
  assert.match(body, /\*\*Actionable comments posted: 2\*\*/);
});

test("the review body carries one prompt for an AI agent covering every finding", () => {
  const minor = finding({ line: 13, severity: "medium", category: "correctness", title: "Return value dropped", suggestion: undefined });
  const off = finding({ line: 999, title: "Caller ignores the result", suggestion: undefined });
  const nit = finding({ line: 12, severity: "low", category: "maintainability", title: "Name the magic number", suggestion: undefined });
  const body = buildReviewSubmission(resultWith(minor, finding(), off, nit), DIFF, { ref: REF }).submission.body;
  const block = body.slice(body.indexOf("<summary>🤖 Prompt for all review comments with AI agents</summary>"));
  assert.ok(block.length < body.length, "the section exists");
  assert.match(block, /Inline comments:\n\nIn src\/auth\.js:\n- Around line 12: SQL injection via string concatenation\./);
  assert.match(block, /- Around line 13: Return value dropped\./);
  assert.match(block, /Outside diff range comments:\n\nIn src\/auth\.js:\n- Around line 999: Caller ignores the result\./);
  assert.match(block, /Nitpick comments:[\s\S]*Name the magic number/);
});

test("a review with suggested fixes says how to get them as a pull request, on GitHub only", () => {
  const github = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF }).submission.body;
  assert.match(github, /> \*\*Fix with Cavix:\*\* comment `@cavixcode fix`/);
  const gitlab = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF, platform: "gitlab" }).submission.body;
  assert.doesNotMatch(gitlab, /@cavixcode fix/);
});

test("a suggestion the sandbox watched fail is not offered as one click", () => {
  const failed = finding({
    verification: {
      status: "VERIFIED", exploit: true, reproduced: true, fixWorks: true, fixSource: "generated", reason: "r",
      steps: [{ step: "repro", cmd: "node --test t", code: 0 }, { step: "after-fix", cmd: "node --test t", code: 1 }],
    },
  });
  const c = buildReviewSubmission(resultWith(failed), DIFF, { ref: REF }).submission.comments[0].body;
  assert.doesNotMatch(c, /```suggestion/);
  assert.match(c, /The sandbox did not confirm this exact change/);
  assert.match(c, /a corrected version resolves it/);
});

test("a clean review says so plainly", () => {
  const built = buildReviewSubmission(resultWith(), DIFF, { ref: REF });
  assert.match(built.submission.body, /\*\*No actionable comments were generated in the recent review\.\*\*/);
  assert.equal(built.submission.comments.length, 0);
});

test("the review body links back to the pull request, the commit and every file it read", () => {
  const body = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF }).submission.body;
  assert.match(body, /\[Pull request\]\(https:\/\/github\.com\/acme\/widgets\/pull\/7\)/);
  assert.match(body, /\[`abc1234`\]\(https:\/\/github\.com\/acme\/widgets\/commit\/abc1234def\)/);
  assert.match(body, /<summary>📒 Files selected for processing \(2\)<\/summary>/);
  assert.match(body, /\[`README\.md`\]\(https:\/\/github\.com\/acme\/widgets\/blob\/abc1234def\/README\.md\)/);
});

test("permalinks use each host's own URL grammar", () => {
  const off = finding({ line: 999, endLine: 1001 });
  const cases: Array<[string, RegExp]> = [
    ["gitlab", /https:\/\/gl\.acme\.io\/acme\/widgets\/-\/blob\/abc1234def\/src\/auth\.js#L999-1001/],
    ["bitbucket", /https:\/\/gl\.acme\.io\/acme\/widgets\/src\/abc1234def\/src\/auth\.js#lines-999:1001/],
    ["bitbucket-server", /https:\/\/gl\.acme\.io\/projects\/acme\/repos\/widgets\/browse\/src\/auth\.js\?at=abc1234def#999-1001/],
    ["azure-devops", /https:\/\/gl\.acme\.io\/acme\/_git\/widgets\?path=\/src\/auth\.js&version=GCabc1234def&line=999&lineEnd=1001/],
  ];
  for (const [platform, re] of cases) {
    const ref = { ...REF, host: "https://gl.acme.io", platform: platform as "gitlab" };
    const body = buildReviewSubmission(resultWith(off), DIFF, { ref, platform: platform as "gitlab" }).submission.body;
    assert.match(body, re, platform);
    assert.doesNotMatch(body, /github\.com/, `${platform} never links at github.com`);
  }
});

test("pullUrl names the pull request on every host", () => {
  assert.equal(pullUrl(REF), "https://github.com/acme/widgets/pull/7");
  assert.equal(pullUrl({ ...REF, host: "https://gitlab.com", platform: "gitlab" }), "https://gitlab.com/acme/widgets/-/merge_requests/7");
  assert.equal(pullUrl({ ...REF, host: "https://bitbucket.org", platform: "bitbucket" }), "https://bitbucket.org/acme/widgets/pull-requests/7");
  assert.equal(pullUrl({ owner: "a", repo: "b", headSha: "c" }), "", "no number, no link rather than a wrong one");
});

test("without a ref every path and line is named, just unlinked", () => {
  const body = buildReviewSubmission(resultWith(finding({ line: 999 })), DIFF).submission.body;
  assert.match(body, /`999`: \*\*SQL injection via string concatenation\.\*\*/);
  assert.doesNotMatch(body, /\]\(http/);
});

test("a huge review is trimmed to fit the host's comment limit, dropping whole sections", () => {
  const many = Array.from({ length: 400 }, (_, i) =>
    finding({ line: 1000 + i, title: `Finding number ${i}`, body: "x".repeat(400) }),
  );
  const body = buildReviewSubmission(resultWith(...many), DIFF, { ref: REF }).submission.body;
  assert.ok(body.length <= 60_000, `body is ${body.length} chars`);
  assert.match(body, /\*\*Actionable comments posted: 400\*\*/);
  assert.match(body, /further section/);
});

test("a verified finding carries its sandbox transcript", () => {
  const proof: Verification = {
    status: "VERIFIED",
    exploit: false,
    reproduced: true,
    fixWorks: true,
    suitePasses: true,
    reason: "bug reproduced by a failing test",
    testPath: "auth.repro.test.mjs",
    steps: [
      { step: "repro", cmd: "node --test auth.repro.test.mjs", code: 1 },
      { step: "after-fix", cmd: "node --test auth.repro.test.mjs", code: 0 },
    ],
  };
  const body = buildReviewSubmission(resultWith(finding({ verification: proof })), DIFF, { ref: REF }).submission.comments[0].body;
  assert.match(body, /_🔒 Security_ \| _🟠 Major_ \| _🔬 Verified_/);
  assert.match(body, /🔬 Execution proof: the bug reproduced in a sealed sandbox/);
  assert.match(body, /\[repro\].*→ exit 1 +bug reproduced/);
  assert.match(body, /\[after-fix\].*→ exit 0 +suggested fix resolves it/);

  const exploit = buildReviewSubmission(resultWith(finding({ verification: { ...proof, exploit: true } })), DIFF, { ref: REF });
  assert.match(exploit.submission.comments[0].body, /the exploit ran in a sealed sandbox/);
});

test("what verification and grounding removed is stated in the review details", () => {
  const body = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF, suppressedCount: 2, refutedCount: 3 }).submission.body;
  assert.match(body, /3 candidate findings dropped after checking them against the code/);
  assert.match(body, /2 findings suppressed after the sandbox could not reproduce them/);
});

test("files the owner excluded are listed, so coverage is never overstated", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, { ref: REF, excludedFiles: ["vendor/lib.min.js"] }).submission.body;
  assert.match(body, /<summary>🚫 Files ignored due to path filters \(1\)<\/summary>/);
  assert.match(body, /vendor\/lib\.min\.js/);
});

test("cost is shown only when it was measured", () => {
  const free = buildReviewSubmission(resultWith(), DIFF, { ref: REF }).submission.body;
  assert.doesNotMatch(free, /\$0\.0000/, "an unpriced model is not a free review");
  const paid = buildReviewSubmission({ ...resultWith(), costUsd: 0.0123 }, DIFF, { ref: REF }).submission.body;
  assert.match(paid, /\$0\.0123/);
});

test("only Cavix's own markers appear; the model's emoji and typographic dashes are stripped", () => {
  const f = finding({ title: "🚀 Race — on cache 🔥", body: "It’s racy… “really” 😅." });
  const nit = finding({ line: 13, severity: "low", category: "maintainability", title: "Tidy ✨" });
  const built = buildReviewSubmission(resultWith(f, nit), DIFF, { ref: REF, carried: [], suppressedCount: 1 });
  const walk = buildWalkthroughComment(resultWith(f), DIFF, { ref: REF, trace: TRACE });
  const all = [built.submission.body, walk, ...built.submission.comments.map((c) => c.body)].join("\n");
  const allowed = new Set<string>(APPROVED_MARKERS);
  for (const m of all.match(PICTOGRAPHS) ?? []) assert.ok(allowed.has(m), `unexpected marker ${m}`);
  assert.doesNotMatch(all, /🚀|🔥|😅|✨/, "model emoji never reach the page");
  assert.doesNotMatch(all, /[—–“”‘’…]/);
  assert.equal(plain("a — b"), "a, b");
});

// ── the description block ────────────────────────────────────────────────────

const NOTES: ReviewResult = {
  ...resultWith(),
  releaseNotes: [
    { category: "Security", items: ["Login queries are parameterised."] },
    { category: "Bug Fixes", items: ["Tokens are cached per user."] },
  ],
};

test("the description gets release notes under 'Summary by Cavix', below the author's text", () => {
  const body = buildPullDescription("Fixes #12.", NOTES, DIFF, REF);
  assert.match(body, /^Fixes #12\.\n\n---\n\n<!-- cavix:summary:start -->\n## Summary by Cavix\n\n/);
  assert.match(body, /\* \*\*Security\*\*\n  \* Login queries are parameterised\./);
  assert.match(body, /\* \*\*Bug Fixes\*\*\n  \* Tokens are cached per user\./);
  assert.ok(body.endsWith(SUMMARY_END));
  assert.doesNotMatch(body, /finding|severity|SQL injection/i, "nothing a fix would make untrue");
});

test("a re-review replaces the block in place instead of stacking another", () => {
  const once = buildPullDescription("Fixes #12.", NOTES, DIFF, REF);
  const twice = buildPullDescription(once + "\n\nAuthor added this later.", resultWith(), DIFF, REF);
  assert.equal(twice.split(SUMMARY_START).length - 1, 1);
  assert.match(twice, /Adds a DB query during login\./, "falls back to the summary paragraph without release notes");
  assert.match(twice, /Author added this later\./);
});

test("an empty description gets the block alone", () => {
  const body = buildPullDescription("", NOTES, DIFF, REF);
  assert.ok(body.startsWith(`${SUMMARY_START}\n## Summary by Cavix`));
});

test("switching the summary off takes Cavix's block out of the description", () => {
  const once = buildPullDescription("Fixes #12.", NOTES, DIFF, REF);
  const off = buildPullDescription(once, NOTES, DIFF, REF, { ...ALL_SECTIONS, summary: false });
  assert.equal(off, "Fixes #12.");
});

// ── the walkthrough comment ──────────────────────────────────────────────────

test("the walkthrough has the paragraph, a complete change table and the effort", () => {
  const result: ReviewResult = {
    ...resultWith(),
    summary: "Login looks the user up before issuing a token.",
    changes: [{ label: "Authentication", files: ["src/auth.js", "src/ghost.js"], summary: "Queries the user during login." }],
    effort: 3,
    effortMinutes: 25,
  };
  const body = buildWalkthroughComment(result, DIFF, { ref: REF });
  assert.ok(body.startsWith(WALKTHROUGH_MARKER));
  assert.match(body, /## Walkthrough\n\nLogin looks the user up before issuing a token\./);
  assert.match(body, /\| Cohort \/ File\(s\) \| Summary \|/);
  assert.match(body, /\| \*\*Authentication\*\*<br>\[`src\/auth\.js`\]\S+ \| Queries the user during login\. \|/);
  assert.doesNotMatch(body, /ghost\.js/, "a file the model invented is not listed");
  assert.match(body, /\| \[`README\.md`\]\S+ \| Changes in `# Project`\. \|/, "a file the model forgot still gets a row");
  assert.match(body, /## Estimated code review effort\n\n🎯 3 \(Moderate\) \| ⏱️ ~25 minutes/);
});

test("the sequence diagram: the model's when it drew one, the measured trace otherwise, never when switched off", () => {
  const drawn = buildWalkthroughComment(
    { ...resultWith(), diagram: "sequenceDiagram\n  participant A\n  participant B\n  A->>B: login()" },
    DIFF,
    { ref: REF },
  );
  assert.match(drawn, /## Sequence Diagram\(s\)\n\n```mermaid\nsequenceDiagram/);

  const traced = buildWalkthroughComment(resultWith(), DIFF, { ref: REF, trace: TRACE });
  assert.match(traced, /```mermaid\nsequenceDiagram/);
  assert.match(traced, /Traced from `login`/);

  const off = buildWalkthroughComment(resultWith(), DIFF, { ref: REF, trace: TRACE, sections: { ...ALL_SECTIONS, sequenceDiagram: false } });
  assert.doesNotMatch(off, /mermaid/);
});

test("when the description cannot be written the release notes fold into the walkthrough", () => {
  const body = buildWalkthroughComment(NOTES, DIFF, { ref: REF, includeSummary: true });
  assert.match(body, /<summary>📝 Summary by Cavix<\/summary>/);
  assert.match(body, /Login queries are parameterised\./);
});

// ── resolved comments and the check ──────────────────────────────────────────

test("a resolved comment keeps the original under a fold and can never be mistaken for a live one", () => {
  const live = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF }).submission.comments[0].body;
  const fp = fingerprintFromComment(live)!;
  const resolved = buildResolvedComment(live, fp, "fedcba9876", REF);
  assert.match(resolved, /_✅ Addressed in commit \[`fedcba9`\]/);
  assert.match(resolved, /<summary>Original comment<\/summary>/);
  assert.match(resolved, /SQL injection via string concatenation/);
  assert.equal(fingerprintFromComment(resolved), null, "a later review never adopts or re-resolves it");
});

test("the check title counts only actionable findings and names the worst", () => {
  const nit = finding({ line: 13, severity: "low", category: "maintainability", title: "Unused value" });
  const out = buildCheckOutput(resultWith(finding(), nit), DIFF, { ref: REF });
  assert.equal(out.title, "Review complete. 1 actionable finding, highest major");
  assert.match(out.summary, /1 nitpick listed in the review\./);
  assert.match(out.summary, /\[pull request\]\(https:\/\/github\.com\/acme\/widgets\/pull\/7\)/);
});

test("the walkthrough reports the title and description checks, failures open, passes folded", () => {
  const body = buildWalkthroughComment(
    {
      ...resultWith(),
      checks: [
        { name: "Title check", status: "pass", explanation: "Describes the login change." },
        { name: "Description check", status: "fail", explanation: "Says it speeds up login; the code does not." },
      ],
    },
    DIFF,
    { ref: REF },
  );
  assert.match(body, /## Pre-merge checks\n\n<details open>\n<summary>❌ Failed checks \(1\)<\/summary>/);
  assert.match(body, /\| Description check \| ⚠️ Warning \| Says it speeds up login; the code does not\. \|/);
  assert.match(body, /<details>\n<summary>✅ Passed checks \(1\)<\/summary>/);
});

test("files the model did not group are grouped by directory, never listed one row per file", () => {
  const many = ["a", "b", "c"]
    .map((n) => `diff --git a/src/api/${n}.ts b/src/api/${n}.ts\n--- a/src/api/${n}.ts\n+++ b/src/api/${n}.ts\n@@ -1,1 +1,2 @@\n x\n+y\n`)
    .join("");
  const body = buildWalkthroughComment(
    { ...resultWith(), walkthrough: [{ path: "src/api/a.ts", summary: "Validates the refund amount" }] },
    many,
    { ref: REF },
  );
  const rows = body.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Cohort") && !l.startsWith("| :--"));
  assert.equal(rows.length, 1, "one cohort for one directory");
  assert.match(rows[0], /\*\*src\/api\*\*<br>/);
  assert.match(rows[0], /Validates the refund amount\./);
});

test("without release notes the summary is still a list of changes, not a paragraph", () => {
  const body = buildPullDescription(
    "",
    { ...resultWith(), summary: "Login now looks the user up first. Tokens are cached per user." },
    DIFF,
    REF,
  );
  assert.match(body, /## Summary by Cavix\n\n\* \*\*Changes\*\*\n  \* Login now looks the user up first\.\n  \* Tokens are cached per user\./);
});
