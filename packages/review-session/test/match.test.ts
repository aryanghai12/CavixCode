import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding } from "@cavix/core";
import { fingerprintOf, matchPriorFindings, reconcile, type LedgerEntry, type PrLedger } from "@cavix/review-session";

// Re-review identity and resolution.
//
// A model asked about the same code twice words its finding differently. With
// exact matching the old entry looked fixed and the new one looked new, every
// push. And "the file changed" was taken as "the finding was fixed", so an edit
// on line 300 cleared a finding on line 12.

function finding(over: Partial<Finding> = {}): Finding {
  return {
    path: "src/refund.ts",
    line: 40,
    severity: "high",
    category: "correctness",
    title: "Refund is retried without an idempotency key",
    body: "A timeout retries `charge` with no idempotency key, so the customer can be refunded twice.",
    source: "llm",
    confidence: 0.9,
    ...over,
  };
}

function entry(f: Finding, over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    fingerprint: fingerprintOf(f),
    path: f.path,
    line: f.line,
    severity: f.severity,
    category: f.category,
    title: f.title,
    body: f.body,
    firstSeenSha: "h1",
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    lastSeenSha: "h1",
    lastSeenAt: "2026-12-01T00:00:00.000Z",
    timesReported: 1,
    fileDigest: "old-digest",
    state: "open",
    ...over,
  };
}

test("a reworded re-report keeps the earlier finding's identity", () => {
  const before = finding();
  const reworded = finding({ line: 42, title: "Refund retry lacks an idempotency key", body: "Retrying the refund after a timeout can refund twice." });
  const [matched] = matchPriorFindings([entry(before)], [reworded]);
  assert.equal(fingerprintOf(matched), fingerprintOf(before));
});

test("a different defect nearby is not swallowed by an earlier one", () => {
  const before = finding();
  const other = finding({ line: 41, category: "security", title: "Refund amount is taken from the request body", body: "An attacker can set the amount." });
  const [m] = matchPriorFindings([entry(before)], [other]);
  assert.notEqual(fingerprintOf(m), fingerprintOf(before));
});

test("each earlier finding is claimed once, by its best match", () => {
  const before = finding();
  const a = finding({ line: 40 });
  const b = finding({ line: 47, title: "Refund retried without idempotency" });
  const out = matchPriorFindings([entry(before)], [b, a]);
  const fps = out.map((f) => fingerprintOf(f));
  assert.equal(fps.filter((fp) => fp === fingerprintOf(before)).length, 1);
  assert.equal(fps[1], fingerprintOf(before), "the exact one wins over the near one");
});

const DIFF = `diff --git a/src/refund.ts b/src/refund.ts
--- a/src/refund.ts
+++ b/src/refund.ts
@@ -38,3 +38,4 @@ export async function refund(id) {
   const order = await load(id);
+  log("refund", id);
   return charge(order);
 }
`;

function ledgerWith(e: LedgerEntry): PrLedger {
  return { entries: [e], reviewsUsed: 1, lastHeadSha: "h1" };
}

test("an earlier finding the code check says is still there stays open, though its file changed", () => {
  const e = entry(finding());
  const out = reconcile({ prior: ledgerWith(e), findings: [], diff: DIFF, headSha: "h2", verdicts: new Map([[e.fingerprint, "open"]]) });
  assert.equal(out.carried.length, 1);
  assert.equal(out.resolved.length, 0);
});

test("an earlier finding the code check says is fixed is resolved", () => {
  const e = entry(finding());
  const out = reconcile({ prior: ledgerWith(e), findings: [], diff: DIFF, headSha: "h2", verdicts: new Map([[e.fingerprint, "fixed"]]) });
  assert.equal(out.resolved.length, 1);
  assert.equal(out.resolved[0].resolution, "fixed");
});

test("nothing can resolve a finding whose file did not change at all", () => {
  // The digest is equal, so the code is byte-identical: a "fixed" verdict here
  // can only be a model mistake, and the finding stays open.
  const e = entry(finding());
  const digest = reconcile({ prior: { entries: [], reviewsUsed: 0 }, findings: [finding()], diff: DIFF, headSha: "h1" }).ledger.entries[0].fileDigest;
  const same = { ...e, fileDigest: digest };
  const out = reconcile({ prior: ledgerWith(same), findings: [], diff: DIFF, headSha: "h2", verdicts: new Map([[e.fingerprint, "fixed"]]) });
  assert.equal(out.carried.length, 1);
  assert.equal(out.resolved.length, 0);
});

test("the ledger keeps what the finding said, for the next resolution check", () => {
  const out = reconcile({ prior: { entries: [], reviewsUsed: 0 }, findings: [finding()], diff: DIFF, headSha: "h1" });
  assert.match(out.ledger.entries[0].body ?? "", /refunded twice/);
});
