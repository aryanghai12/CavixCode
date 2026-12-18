import { test } from "node:test";
import assert from "node:assert/strict";
import { parseModelReview, extractJsonObject } from "@cavix/orchestrator";

test("extractJsonObject: pulls JSON out of prose + code fences", () => {
  const text = 'Sure, here is the review:\n```json\n{"summary":"ok","findings":[]}\n```\nThanks!';
  assert.equal(extractJsonObject(text), '{"summary":"ok","findings":[]}');
});

test("extractJsonObject: handles braces inside strings", () => {
  const text = '{"summary":"use {curly} carefully","findings":[]}';
  assert.equal(extractJsonObject(text), text);
});

test("parseModelReview: coerces a valid finding and tags source=llm", () => {
  const text = JSON.stringify({
    summary: "Adds a query.",
    findings: [
      {
        path: "src/auth.js",
        line: 13,
        severity: "high",
        category: "security",
        title: "SQL injection",
        body: "User id concatenated into SQL.",
        suggestion: "db.query('... WHERE id = ?', [user.id])",
        confidence: 0.9,
      },
    ],
  });
  const parsed = parseModelReview(text);
  assert.equal(parsed.summary, "Adds a query.");
  assert.equal(parsed.findings.length, 1);
  const f = parsed.findings[0];
  assert.equal(f.source, "llm");
  assert.equal(f.severity, "high");
  assert.equal(f.line, 13);
});

test("parseModelReview: drops malformed findings but keeps good ones", () => {
  const text = JSON.stringify({
    summary: "mixed",
    findings: [
      { path: "", line: 1, title: "no path" }, // invalid → dropped
      { path: "a.js", line: 0, title: "bad line" }, // invalid → dropped
      { path: "a.js", line: 5, title: "good", severity: "weird", confidence: 7 }, // kept, coerced
    ],
  });
  const parsed = parseModelReview(text);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].severity, "info"); // unknown severity → info
  assert.equal(parsed.findings[0].confidence, 1); // clamped to [0,1]
});

test("parseModelReview: reads the per-file walkthrough and the effort dial", () => {
  const text = JSON.stringify({
    summary: "Refactors refunds.",
    walkthrough: [
      { path: "refund.ts", summary: "Add idempotency guard before issuing a refund" },
      { path: "", summary: "no path" }, // invalid → dropped
      { path: "webhook.ts", summary: "  " }, // empty summary → dropped
      "not an object", // invalid → dropped
    ],
    effort: 3,
    findings: [],
  });
  const parsed = parseModelReview(text);
  assert.deepEqual(parsed.walkthrough, [
    { path: "refund.ts", summary: "Add idempotency guard before issuing a refund" },
  ]);
  assert.equal(parsed.effort, 3);
});

test("parseModelReview: an out-of-range or missing effort is discarded, not guessed", () => {
  assert.equal(parseModelReview(JSON.stringify({ summary: "x", effort: 9, findings: [] })).effort, undefined);
  assert.equal(parseModelReview(JSON.stringify({ summary: "x", findings: [] })).effort, undefined);
  assert.equal(parseModelReview(JSON.stringify({ summary: "x", effort: 2.4, findings: [] })).effort, 2);
});

test("parseModelReview: a reply with no walkthrough is still a valid review", () => {
  const parsed = parseModelReview(JSON.stringify({ summary: "ok", findings: [] }));
  assert.deepEqual(parsed.walkthrough, []);
});

test("parseModelReview: throws on totally non-JSON reply", () => {
  assert.throws(() => parseModelReview("I could not analyze this."), /no JSON object/);
});

test("parseModelReview: a reply cut off at the output limit keeps every finding that closed", () => {
  const full = JSON.stringify({
    summary: "Adds refunds.",
    findings: [
      { path: "a.js", line: 3, severity: "high", category: "correctness", title: "First", body: "b", confidence: 0.9 },
      { path: "a.js", line: 9, severity: "high", category: "correctness", title: "Second", body: "b", confidence: 0.9 },
    ],
  });
  const cut = full.slice(0, full.indexOf('"Second"') + 4);
  const parsed = parseModelReview(cut);
  assert.equal(parsed.summary, "Adds refunds.");
  assert.deepEqual(parsed.findings.map((f) => f.title), ["First"]);
});

test("parseModelReview: release notes, change cohorts and a diagram are read and validated", () => {
  const parsed = parseModelReview(
    JSON.stringify({
      summary: "s",
      releaseNotes: [{ category: "bug fixes", items: ["Refunds no longer double-charge."] }, { category: "Tests", items: [] }],
      changes: [{ label: "Refunds", files: ["b/src/refund.js"], summary: "Calls refund." }, { label: "x", files: [], summary: "dropped" }],
      sequenceDiagram: "```mermaid\nsequenceDiagram\n  A->>B: call()\n  B-->>A: ok\n```",
      effortMinutes: 20,
      findings: [],
    }),
  );
  assert.deepEqual(parsed.releaseNotes, [{ category: "Bug Fixes", items: ["Refunds no longer double-charge."] }]);
  assert.deepEqual(parsed.changes, [{ label: "Refunds", files: ["src/refund.js"], summary: "Calls refund." }]);
  assert.match(parsed.diagram, /^sequenceDiagram\n/);
  assert.equal(parsed.effortMinutes, 20);
  assert.equal(parseModelReview(JSON.stringify({ summary: "s", sequenceDiagram: "graph TD; A-->B", findings: [] })).diagram, "", "only a sequence diagram is accepted");
});

test("parseModelReview: a suggestion is stripped of fences and line-number prefixes, and a diff is refused", () => {
  const mk = (suggestion: string) =>
    parseModelReview(JSON.stringify({ summary: "s", findings: [{ path: "a.js", line: 3, title: "t", suggestion }] })).findings[0].suggestion;
  assert.equal(mk("```js\n  return x;\n```"), "  return x;");
  assert.equal(mk("12 + |   return x;\n13   |   y();"), "  return x;\n  y();");
  assert.equal(mk("@@ -1 +1 @@\n-a\n+b"), undefined);
});

test("parseModelReview: title and description checks are read, and malformed ones dropped", () => {
  const parsed = parseModelReview(
    JSON.stringify({
      summary: "s",
      checks: [
        { name: "Title check", status: "PASS", explanation: "Matches the change." },
        { name: "Description check", status: "maybe", explanation: "x" },
      ],
      findings: [],
    }),
  );
  assert.deepEqual(parsed.checks, [{ name: "Title check", status: "pass", explanation: "Matches the change." }]);
});
