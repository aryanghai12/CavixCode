import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewJob } from "@cavix/core";
import { Gateway, FakeProvider, type GatewayConfigData } from "@cavix/gateway";
import { EMPTY_LEDGER, type PrLedger } from "@cavix/review-session";
import {
  FakeGitHubClient,
  Reviewer,
  makeReviewHandler,
  runReview,
  type LedgerClient,
  type LedgerRef,
} from "@cavix/orchestrator";

// A pull request across three pushes, the way CodeRabbit-style review is
// supposed to behave:
//
//   push 1  a real bug is raised, inline, with a walkthrough comment
//   push 2  the author changes the same file but not the bug; the model, told
//           what is already open, does not repeat it. The finding must stay
//           OPEN, because the code check says the problem is still there,
//           even though "the file changed".
//   push 3  the bug is fixed; the code check says so; the finding resolves and
//           its inline comment is marked resolved in place.
//
// The walkthrough is one comment edited in place across all three.

const FILE_V1 = `export async function refund(order) {
  const amount = order.total;
  await gateway.charge(order.customer, amount);
  return amount;
}
`;
const FILE_V2 = `export async function refund(order) {
  const amount = order.total;
  log("refunding", order.id);
  await gateway.charge(order.customer, amount);
  return amount;
}
`;
const FILE_V3 = `export async function refund(order) {
  const amount = order.total;
  log("refunding", order.id);
  await gateway.refund(order.customer, amount);
  return amount;
}
`;

function diffFor(content: string): string {
  const lines = content.trimEnd().split("\n");
  return [
    "diff --git a/src/refund.js b/src/refund.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/refund.js",
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

const BUG = {
  path: "src/refund.js",
  severity: "critical",
  category: "correctness",
  title: "Refund charges the customer instead of refunding",
  body: "`refund` calls `gateway.charge`, so every refund takes money a second time.",
  confidence: 0.95,
};

interface Script {
  findings: unknown[];
  resolution?: "open" | "fixed";
  onReview?: () => void;
}

function wire(script: Script) {
  const calls: string[] = [];
  const provider = new FakeProvider((req) => {
    const system = req.system ?? "";
    calls.push(system.slice(0, 40));
    if (system.includes("verification judge")) {
      // Confirm whatever was proposed.
      const ids = [...req.messages[0].content.matchAll(/### Finding (\d+):/g)].map((m) => Number(m[1]));
      return JSON.stringify({ verdicts: ids.map((id) => ({ id, verdict: "confirmed", reason: "line 3 calls charge" })) });
    }
    if (system.includes("checking whether findings from an earlier review")) {
      return JSON.stringify({ results: [{ id: 1, status: script.resolution ?? "open", reason: "see line 4" }] });
    }
    script.onReview?.();
    return JSON.stringify({ summary: "Adds a refund path.", findings: script.findings });
  });
  const config: GatewayConfigData = { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } };
  const gateway = new Gateway({ providers: new Map([["fake", provider]]), config });
  return { reviewer: new Reviewer({ gateway }), calls };
}

function job(head: string): ReviewJob {
  return {
    schema_version: "1",
    idempotency_key: `k-${head}`,
    delivery_id: `d-${head}`,
    org: "acme",
    repo: "acme/shop",
    repo_id: 1,
    pr_number: 9,
    action: "synchronize",
    head_sha: head,
    base_sha: "base",
    installation_id: 1,
    priority: 100,
    title: "Add refunds",
    author: "dev",
    enqueued_at: new Date().toISOString(),
  };
}

function memoryLedger(): LedgerClient & { state: PrLedger } {
  const it = {
    state: EMPTY_LEDGER as PrLedger,
    async fetch(_ref: LedgerRef) {
      return { ledger: it.state, known: true };
    },
    async save(_ref: LedgerRef, ledger: PrLedger) {
      it.state = ledger;
      return true;
    },
  };
  return it;
}

test("re-review: a finding stays open until the code says it is fixed, then resolves in place", async () => {
  const ledger = memoryLedger();
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  github.readInlineComments = true;

  // Push 1: the bug is raised.
  {
    const { reviewer } = wire({ findings: [{ ...BUG, line: 3 }] });
    const out = await runReview(job("h1"), { github, reviewer, ledger });
    assert.equal(out.inlineCount, 1);
    assert.match(github.lastReview()!.comments[0].body, /Refund charges the customer/);
  }

  // Push 2: same file, unrelated edit, bug still there. The model stays quiet
  // about it (it was told it is already open); the code check says "open".
  {
    const { reviewer, calls } = wire({ findings: [], resolution: "open" });
    github.push(diffFor(FILE_V2), { "src/refund.js": FILE_V2 });
    const out = await runReview(job("h2"), { github, reviewer, ledger });
    assert.ok(calls.some((c) => c.includes("checking whether findings")), "the code was checked, not just the file digest");
    assert.equal(out.carriedCount, 1, "the file changed, the bug did not: still open");
    assert.equal(out.resolvedCount, 0);
    assert.match(github.lastReview()!.body, /Still open from earlier reviews \(1\)/);
    assert.equal(github.editedComments.length, 0, "an open finding's comment is left alone");
  }

  // Push 3: fixed.
  {
    const { reviewer } = wire({ findings: [], resolution: "fixed" });
    github.push(diffFor(FILE_V3), { "src/refund.js": FILE_V3 });
    const out = await runReview(job("h3"), { github, reviewer, ledger });
    assert.equal(out.resolvedCount, 1);
    assert.equal(out.carriedCount, 0);
    assert.match(github.lastReview()!.body, /Resolved since the last review \(1\)/);
    assert.equal(github.editedComments.length, 1, "the original inline comment is marked resolved");
    assert.match(github.editedComments[0].body, /_✅ Addressed in commit \[`h3`\]/);
    assert.match(github.editedComments[0].body, /Refund charges the customer/);
  }

  // One walkthrough comment, edited in place, never stacked.
  assert.equal(github.comments.filter((c) => c.includes("cavix:walkthrough")).length, 1);

  // One current review. The two before it are collapsed to a pointer, so the
  // pull request does not show three reviews that disagree about what is open.
  const [first, second, third] = github.submissions.map((s) => s.review.body);
  assert.match(first, /_Superseded by \[a newer Cavix review\]/);
  assert.match(second, /_Superseded by \[a newer Cavix review\]/);
  assert.doesNotMatch(third, /Superseded/);
  assert.match(first, /<!-- cavix:review -->/, "still recognisably Cavix's, so the commit it reviewed is still known");
});

test("re-review: a reworded re-report is not posted again as a new comment", async () => {
  const ledger = memoryLedger();
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  github.readInlineComments = true;
  await runReview(job("h1"), { github, reviewer: wire({ findings: [{ ...BUG, line: 3 }] }).reviewer, ledger });

  const reworded = { ...BUG, line: 3, title: "Refund path charges instead of refunding", body: "`gateway.charge` is called in `refund`, charging the customer again." };
  const out = await runReview(job("h2"), { github, reviewer: wire({ findings: [reworded] }).reviewer, ledger });
  assert.equal(out.findingCount, 1);
  assert.equal(github.lastReview()!.comments.length, 0, "the existing comment already says it");
  assert.equal(ledger.state.entries.length, 1, "one defect, one ledger entry");
  assert.equal(ledger.state.entries[0].timesReported, 2);
});

test("a pull request merged while it was being reviewed gets no review", async () => {
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  const { reviewer } = wire({
    findings: [{ ...BUG, line: 3 }],
    onReview: () => {
      github.pullState = "closed";
    },
  });
  const out = await runReview(job("h1"), { github, reviewer });
  assert.equal(github.submissions.length, 0, "nothing is posted to a merged pull request");
  assert.match(out.skipped ?? "", /closed while it was being reviewed/);
  assert.equal(github.lastCheckRun()?.conclusion, "neutral", "and the check does not spin forever");
});

test("the judge removes what it refutes against the code, and the review says how many", async () => {
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  const provider = new FakeProvider((req) => {
    const system = req.system ?? "";
    if (system.includes("verification judge")) {
      const verdicts = [...req.messages[0].content.matchAll(/### Finding (\d+): \[[^\]]+\] (.+)/g)].map((m) => {
        const id = Number(m[1]);
        if (/order\.total/.test(m[2])) return { id, verdict: "rejected", reason: "line 2 reads order.total, which the caller always sets" };
        if (/ignored/.test(m[2])) return { id, verdict: "uncertain", severity: "high", reason: "depends on gateway behaviour not shown" };
        return { id, verdict: "confirmed", reason: "line 3 calls charge" };
      });
      return JSON.stringify({ verdicts });
    }
    return JSON.stringify({
      summary: "s",
      findings: [
        { ...BUG, line: 3 },
        { path: "src/refund.js", line: 2, severity: "high", category: "correctness", title: "order.total may be undefined", body: "Could be undefined.", confidence: 0.7 },
        { path: "src/refund.js", line: 4, severity: "critical", category: "reliability", title: "Charge result is ignored", body: "The gateway may fail silently.", confidence: 0.7 },
      ],
    });
  });
  const gateway = new Gateway({ providers: new Map([["fake", provider]]), config: { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } } });
  const out = await runReview(job("h1"), { github, reviewer: new Reviewer({ gateway }) });

  const all = [github.lastReview()!.body, ...github.lastReview()!.comments.map((c) => c.body)].join("\n");
  assert.equal(out.findingCount, 1);
  assert.doesNotMatch(all, /order\.total may be undefined/, "refuted findings never reach the pull request");
  assert.doesNotMatch(all, /Charge result is ignored/, "nor do findings the code could not confirm");
  assert.match(github.lastReview()!.body, /1 candidate finding dropped after checking it against the code/);
  assert.match(github.lastReview()!.body, /1 candidate finding left out because the code could not confirm it/);
});

test("an unconfirmed high-severity security finding is still posted, capped at minor", async () => {
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  const provider = new FakeProvider((req) => {
    if ((req.system ?? "").includes("verification judge")) {
      const verdicts = [...req.messages[0].content.matchAll(/### Finding (\d+):/g)].map((m) => ({ id: Number(m[1]), verdict: "uncertain", reason: "auth middleware not shown" }));
      return JSON.stringify({ verdicts });
    }
    return JSON.stringify({
      summary: "s",
      findings: [{ path: "src/refund.js", line: 3, severity: "high", category: "security", title: "Refund route has no ownership check", body: "Any caller can refund any order.", confidence: 0.8 }],
    });
  });
  const gateway = new Gateway({ providers: new Map([["fake", provider]]), config: { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } } });
  const out = await runReview(job("h1"), { github, reviewer: new Reviewer({ gateway }) });
  assert.equal(out.findingCount, 1);
  const all = [github.lastReview()!.body, ...github.lastReview()!.comments.map((c) => c.body)].join("\n");
  assert.match(all, /_🔒 Security_ \| _🟡 Minor_\n\n\*\*Refund route has no ownership check\.\*\*/);
});

test("a review the host refuses over one inline anchor is re-posted with every finding in the body", async () => {
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 }, rejectInlineComments: true });
  const { reviewer } = wire({ findings: [{ ...BUG, line: 3 }] });
  await runReview(job("h1"), { github, reviewer });
  assert.equal(github.submissions.length, 1, "the review landed");
  const review = github.lastReview()!;
  assert.equal(review.comments.length, 0);
  assert.match(review.body, /\*\*Actionable comments posted: 1\*\*/);
  assert.match(review.body, /<summary>⚠️ Review comments \(1\)<\/summary>/);
  assert.match(review.body, /Refund charges the customer instead of refunding/);
});

test("a finding on a file the pull request does not touch is dropped, not posted", async () => {
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  const { reviewer } = wire({ findings: [{ ...BUG, line: 3 }, { ...BUG, path: "src/ghost.js", line: 1, title: "Invented" }] });
  const out = await runReview(job("h1"), { github, reviewer });
  assert.equal(out.findingCount, 1);
  assert.doesNotMatch(github.lastReview()!.body, /ghost\.js|Invented/);
});

test("a queue replayed after a restart reviews nothing it already reviewed", async () => {
  // Render sleeps the service, webhooks queue up, the service wakes and drains
  // them. Each job used to become a review, including for commits Cavix had
  // already reviewed and pull requests merged in the meantime.
  const github = new FakeGitHubClient({ diff: diffFor(FILE_V1), files: { "src/refund.js": FILE_V1 } });
  const { reviewer, calls } = wire({ findings: [{ ...BUG, line: 3 }] });
  const handler = makeReviewHandler({ github, reviewer });
  await handler(job("h1"));
  const spent = calls.length;
  await handler(job("h1")); // redelivered
  github.pullState = "closed";
  await handler(job("h2")); // a later push, processed after the merge
  assert.equal(github.submissions.length, 1);
  assert.equal(calls.length, spent, "no model calls for any of the replayed jobs");
});
