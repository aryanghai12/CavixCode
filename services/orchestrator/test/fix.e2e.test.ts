import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewJob } from "@cavix/core";
import { Gateway, FakeProvider, type GatewayConfigData } from "@cavix/gateway";
import { EMPTY_LEDGER, type LedgerEntry, type PrLedger } from "@cavix/review-session";
import { FakeGitHubClient, Reviewer, makeReviewHandler, type LedgerClient, type LedgerRef } from "@cavix/orchestrator";
import { planFixes } from "../src/workflow/fix.ts";

// "@cavixcode fix": the review's committable suggestions, as one draft pull
// request against the pull request's own branch.

const FILE = [
  "export function pageOf(items, page, perPage = 20) {",
  "  const start = page * perPage;",
  "  return items.slice(start, start + perPage);",
  "}",
  "export function pageCount(total, perPage = 20) {",
  "  return Math.floor(total / perPage);",
  "}",
  "",
].join("\n");

const DIFF = [
  "diff --git a/src/page.js b/src/page.js",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/page.js",
  "@@ -0,0 +1,7 @@",
  ...FILE.trimEnd().split("\n").map((l) => `+${l}`),
  "",
].join("\n");

const FINDINGS = [
  { path: "src/page.js", line: 2, severity: "high", category: "correctness", title: "Page 1 skips the first page", body: "Pages are 1-based, so `page * perPage` starts one page late.", suggestion: "  const start = (page - 1) * perPage;", confidence: 0.9 },
  { path: "src/page.js", line: 6, severity: "high", category: "correctness", title: "A partial last page is not counted", body: "`Math.floor` drops the remainder.", suggestion: "  return Math.ceil(total / perPage);", confidence: 0.9 },
];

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

function reviewer() {
  const provider = new FakeProvider((req) => {
    if ((req.system ?? "").includes("verification judge")) {
      const ids = [...req.messages[0].content.matchAll(/### Finding (\d+):/g)].map((m) => Number(m[1]));
      return JSON.stringify({ verdicts: ids.map((id) => ({ id, verdict: "confirmed", reason: "see the line" })) });
    }
    return JSON.stringify({ summary: "Adds paging.", findings: FINDINGS });
  });
  const config: GatewayConfigData = { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } };
  return new Reviewer({ gateway: new Gateway({ providers: new Map([["fake", provider]]), config }) });
}

function job(over: Partial<ReviewJob> = {}): ReviewJob {
  return {
    schema_version: "1",
    idempotency_key: `k-${over.command ?? "auto"}`,
    delivery_id: `d-${over.command ?? "auto"}`,
    org: "acme",
    repo: "acme/shop",
    repo_id: 1,
    pr_number: 5,
    action: "opened",
    head_sha: "h1",
    base_sha: "base",
    installation_id: 1,
    priority: 100,
    title: "Add paging",
    author: "dev",
    enqueued_at: new Date().toISOString(),
    ...over,
  };
}

const command = (name: string) =>
  job({ action: "command", trigger: "command", command: name, command_args: "", comment_id: 77, author_association: "OWNER", head_sha: "" });

test("@cavixcode fix opens one draft pull request applying the review's suggestions", async () => {
  const github = new FakeGitHubClient({ diff: DIFF, headSha: "h1", files: { "src/page.js": FILE } });
  const ledger = memoryLedger();
  const handler = makeReviewHandler({ github, reviewer: reviewer(), ledger, gate: async () => ({ enabled: true, org: "acme" }) });

  await handler(job());
  // The review offers the fix and says how to get it as a pull request.
  assert.match(github.lastReview()!.body, /comment `@cavixcode fix` and Cavix opens a draft pull request against this branch that applies 2 suggested fixes/);
  assert.match(github.lastReview()!.body, /<summary>🤖 Prompt for all review comments with AI agents<\/summary>/);

  await handler(command("fix"));
  assert.equal(github.fixPrs.length, 1);
  const { req } = github.fixPrs[0];
  assert.equal(req.branch, "cavix/fix-pr-5");
  assert.deepEqual(req.files.map((f) => f.path), ["src/page.js"]);
  assert.equal(
    req.files[0].content,
    FILE.replace("const start = page * perPage;", "const start = (page - 1) * perPage;").replace("Math.floor", "Math.ceil"),
  );
  assert.match(req.body, /Page 1 skips the first page/);
  assert.match(github.comments.at(-1) ?? "", /Opened draft pull request \[#901\]\(\S+\)\*\* with 2 fixes/);
});

test("a fork or a missing permission is explained, not a crash", async () => {
  const github = new FakeGitHubClient({ diff: DIFF, headSha: "h1", files: { "src/page.js": FILE } });
  github.refuseFixPr = "This pull request comes from a fork.";
  const ledger = memoryLedger();
  const handler = makeReviewHandler({ github, reviewer: reviewer(), ledger, gate: async () => ({ enabled: true, org: "acme" }) });
  await handler(job());
  await handler(command("fix"));
  assert.match(github.comments.at(-1) ?? "", /Cavix could not open a fix pull request\.\*\* This pull request comes from a fork\./);
});

test("a fix is only applied to the commit it was written for, and overlapping fixes are not stacked", () => {
  const entry = (over: Partial<LedgerEntry>): LedgerEntry => ({
    fingerprint: Math.random().toString(16).slice(2, 18),
    path: "src/page.js",
    line: 2,
    severity: "high",
    category: "correctness",
    title: "t",
    firstSeenSha: "h1",
    firstSeenAt: "",
    lastSeenSha: "h1",
    lastSeenAt: "",
    timesReported: 1,
    fileDigest: "",
    state: "open",
    suggestion: "  const start = (page - 1) * perPage;",
    ...over,
  });
  const plan = planFixes(
    [
      entry({}),
      entry({ line: 2, endLine: 3, suggestion: "  return items;", title: "overlapping" }),
      entry({ line: 6, lastSeenSha: "h0", suggestion: "  return 0;", title: "stale" }),
    ],
    () => FILE,
    "h1",
  );
  assert.equal(plan.applied.length, 1);
  assert.deepEqual(plan.skipped.map((s) => s.entry.title).sort(), ["overlapping", "stale"]);
});

test("a security finding the judge rejected is posted when the sandbox reproduces it, and stays dropped when it does not", async () => {
  const traversal = {
    path: "src/page.js", line: 2, severity: "high", category: "security",
    title: "Prefix check lets a sibling directory through", body: "`startsWith(base)` accepts `../exports-evil/x`.", confidence: 0.8,
  };
  const nit = { path: "src/page.js", line: 6, severity: "high", category: "correctness", title: "Imagined bug", body: "Not real.", confidence: 0.8 };
  const provider = new FakeProvider((req) => {
    if ((req.system ?? "").includes("verification judge")) {
      const ids = [...req.messages[0].content.matchAll(/### Finding (\d+):/g)].map((m) => Number(m[1]));
      return JSON.stringify({ verdicts: ids.map((id) => ({ id, verdict: "rejected", reason: "a check exists" })) });
    }
    return JSON.stringify({ summary: "s", findings: [traversal, nit] });
  });
  const config: GatewayConfigData = { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } };
  const github = new FakeGitHubClient({ diff: DIFF, headSha: "h1", files: { "src/page.js": FILE } });
  const handler = makeReviewHandler({
    github,
    reviewer: new Reviewer({ gateway: new Gateway({ providers: new Map([["fake", provider]]), config }) }),
    gate: async () => ({ enabled: true, org: "acme" }),
    // Only the traversal reproduces.
    verify: async (findings) => ({
      surfaced: findings.map((f) =>
        /Prefix check/.test(f.title)
          ? { ...f, verification: { status: "VERIFIED" as const, exploit: true, reproduced: true, reason: "PoC passed", steps: [] } }
          : f,
      ),
      suppressed: [],
      verifiedCount: 1,
      costUsd: 0,
    }),
  });
  await handler(job());
  const all = [github.lastReview()!.body, ...github.lastReview()!.comments.map((c) => c.body)].join("\n");
  assert.match(all, /Prefix check lets a sibling directory through/);
  assert.doesNotMatch(all, /Imagined bug/);
  assert.match(github.lastReview()!.body, /1 candidate finding dropped after checking it against the code/);
});
