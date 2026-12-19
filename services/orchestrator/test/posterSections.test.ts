import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding, ReviewResult } from "@cavix/core";
import type { LedgerEntry } from "@cavix/review-session";
import { buildReviewSubmission, fingerprintFromComment, inlineFingerprint } from "@cavix/orchestrator";

// The sections a re-review and a deep review add to the review body: what is
// still open, what this push resolved, what the change can reach, and why a
// merge is being held.

const DIFF = `diff --git a/src/api/refund.ts b/src/api/refund.ts
--- a/src/api/refund.ts
+++ b/src/api/refund.ts
@@ -36,3 +36,6 @@ export async function refund(orderId: string, amount: number) {
   const order = await loadOrder(orderId);
+  const row = await db.query("SELECT * FROM orders WHERE id = " + orderId);
+  return settle(row, amount);
 }
`;

const REF = { owner: "acme", repo: "widgets", headSha: "abc1234567" };

function finding(over: Partial<Finding> = {}): Finding {
  return {
    path: "src/api/refund.ts",
    line: 37,
    severity: "high",
    category: "security",
    title: "SQL injection via orderId",
    body: "orderId is concatenated into the query.",
    source: "llm",
    confidence: 0.9,
    ...over,
  };
}

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    fingerprint: "aaaa1111bbbb2222",
    path: "src/api/ledger.ts",
    line: 210,
    severity: "high",
    category: "correctness",
    title: "Refund is not idempotent under retry",
    firstSeenSha: "old1111",
    firstSeenAt: "2026-08-01T00:00:00.000Z",
    lastSeenSha: "old1111",
    lastSeenAt: "2026-08-01T00:00:00.000Z",
    timesReported: 2,
    fileDigest: "digest",
    state: "open",
    ...over,
  };
}

function resultWith(...findings: Finding[]): ReviewResult {
  return {
    summary: "Adds a refund query.",
    model: "fake-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    costUsd: 0,
    findings,
  };
}

const DELTA = { fromSha: "a3f8c2199", toSha: "7b2e904aa", commits: 2, filesReread: 4, unchangedFiles: 6 };

// ---------- re-review: still open, resolved, the range reviewed ----------

test("findings still open from earlier reviews are listed with where and when", () => {
  const built = buildReviewSubmission(resultWith(), DIFF, { ref: REF, carried: [entry()] });
  const body = built.submission.body;
  assert.match(body, /^<!-- cavix:review -->\n\*\*No new actionable comments\.\*\* 1 finding from earlier reviews is still open, listed below\./);
  assert.doesNotMatch(body, /\[!NOTE\]/, "said once, in the header, not again in a callout");
  assert.match(body, /<summary>🔁 Still open from earlier reviews \(1\)<\/summary>/);
  assert.match(body, /\| 🟠 Major \| Refund is not idempotent under retry <sub>\(2 reviews\)<\/sub> \| \[`src\/api\/ledger\.ts:210`\]/);
  assert.match(body, /\| \[`old1111`\]\S+ \|/);
  assert.doesNotMatch(body, /No actionable comments were generated/, "a PR with open findings is never called clean");
});

test("a pipe in a carried title cannot break the table", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, { ref: REF, carried: [entry({ title: "a | b" })] }).submission.body;
  assert.match(body, /a \\\| b/);
});

test("what this push resolved is shown, struck through", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, {
    ref: REF,
    resolved: [entry({ state: "resolved", resolution: "fixed" })],
    delta: DELTA,
  }).submission.body;
  assert.match(body, /<summary>✅ Resolved since the last review \(1\)<\/summary>/);
  assert.match(body, /~~Refund is not idempotent under retry~~ in `src\/api\/ledger\.ts` \(fixed\)/);
});

test("a finding Cavix withdrew is shown as withdrawn, not as fixed", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, {
    ref: REF,
    resolved: [entry({ state: "resolved", resolution: "withdrawn", title: "Hardcoded API key/secret" })],
  }).submission.body;
  assert.match(body, /~~Hardcoded API key\/secret~~ in `src\/api\/ledger\.ts` \(withdrawn: Cavix re-checked it and no longer stands by it\)/);
});

test("the review details name the commit range a re-review covered", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, { ref: REF, delta: DELTA }).submission.body;
  assert.match(body, /Reviewing files that changed between \[`a3f8c21`\]\S+ and \[`7b2e904`\]\S+ \(4 files changed in this push\)\./);
  assert.match(body, /\*\*Review type:\*\* Incremental/);
});

test("a rewritten history says why nothing was resolved", () => {
  const body = buildReviewSubmission(resultWith(), DIFF, { ref: REF, historyRewritten: true }).submission.body;
  assert.match(body, /rebased or force-pushed/);
});

// ---------- impact ----------

test("impact lists the callers and the routes the graph measured, and how it resolved them", () => {
  const body = buildReviewSubmission(resultWith(finding()), DIFF, {
    ref: REF,
    impact: { callSites: [{ path: "src/api/webhook.ts" }], resolution: "heuristic" },
    reachableFrom: [
      { method: "POST", route: "/refunds", guarded: false },
      { method: "GET", route: "/refunds/:id", guarded: true },
    ],
  }).submission.body;
  assert.match(body, /<summary>🧭 Impact of this change<\/summary>/);
  assert.match(body, /- `POST \/refunds` \(no auth check seen on the route declaration\)/);
  assert.match(body, /- `GET \/refunds\/:id`\n/, "a guarded route makes no claim about authentication");
  assert.match(body, /\[`src\/api\/webhook\.ts`\]/);
  assert.match(body, /Resolved by name matching in the call graph; treat as a guide, not proof\./);
});

test("no measured reach means no impact section, not a hedge", () => {
  const body = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF }).submission.body;
  assert.doesNotMatch(body, /Impact of this change/);
});

test("reachability is capped rather than becoming a wall of routes", () => {
  const routes = Array.from({ length: 9 }, (_, i) => ({ method: "GET", route: `/r${i}`, guarded: true }));
  const body = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF, reachableFrom: routes }).submission.body;
  assert.match(body, /`GET \/r5`/);
  assert.doesNotMatch(body, /`GET \/r6`/);
});

// ---------- why a merge is held ----------

test("a block names where it came from: this review, earlier ones, or both", () => {
  const fresh = buildReviewSubmission(resultWith(finding()), DIFF, { ref: REF, requestChanges: true, blockingFindings: 1 });
  assert.equal(fresh.submission.event, "REQUEST_CHANGES");
  assert.match(fresh.submission.body, /> \[!CAUTION\]\n> \*\*Changes requested\.\*\* 1 finding in this review meets/);

  const carried = buildReviewSubmission(resultWith(), DIFF, {
    ref: REF,
    requestChanges: true,
    blockingFindings: 0,
    carried: [entry()],
  });
  assert.match(carried.submission.body, /1 finding from earlier reviews is still open at this workspace's blocking severity/);
});

test("the inline fingerprint round-trips, and a human's comment is never claimed", () => {
  const f = finding();
  assert.equal(fingerprintFromComment(`text\n${inlineFingerprint(f)}`), inlineFingerprint(f).match(/fp=([0-9a-f]+)/)![1]);
  assert.equal(fingerprintFromComment("LGTM, but see line 12"), null);
});
