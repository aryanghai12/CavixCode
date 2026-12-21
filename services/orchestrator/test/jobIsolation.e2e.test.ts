import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewJob } from "@cavix/core";
import { Gateway, FakeProvider, type LLMProvider } from "@cavix/gateway";
import { decideClaim, finishRun, beginPosting, coerceLedger, type PrLedger, type ReviewRun } from "@cavix/review-session";
import { FakeGitHubClient, Reviewer, makeReviewHandler, runReview, type LedgerClient, type RunClient } from "@cavix/orchestrator";
import { DEFAULT_REVIEW_CONFIG } from "../src/byok/reviewConfig.ts";
import { GITLAB_CAPABILITIES } from "../src/gitlab/rest.ts";

// What one job may not do to the next one.
//
// The handler is built once and serves every pull request for the life of the
// process, so anything a job leaves behind (a swapped client, a held slot, a
// deleted marker) is inherited by whoever comes after it, and shows up as some
// other customer's reviews silently not happening.

const DIFF = `diff --git a/src/a.js b/src/a.js
--- a/src/a.js
+++ b/src/a.js
@@ -1,2 +1,3 @@ function f() {
 const a = 1;
+const b = load(a);
 return a;
`;

const FINDING = {
  path: "src/a.js", line: 2, severity: "high", category: "correctness",
  title: "Result of load is never used", body: "b is assigned and dropped.", confidence: 0.95,
};

let n = 0;
function job(over: Partial<ReviewJob> = {}): ReviewJob {
  n++;
  return {
    schema_version: "1", idempotency_key: `k${n}`, delivery_id: "d", org: "acme", repo: "acme/widget", repo_id: 1,
    pr_number: 7, action: "synchronize", head_sha: "h1", base_sha: "b1", installation_id: 9, priority: 100,
    title: "t", author: "octocat", enqueued_at: "2026-07-01T00:00:00Z", ...over,
  };
}
const command = (name: string, args = ""): ReviewJob =>
  job({ trigger: "command", command: name, command_args: args, comment_id: 1, head_sha: "", base_sha: "", author_association: "OWNER" });

function reviewer(findings: unknown[] = [FINDING]) {
  const seen: string[] = [];
  const provider = new FakeProvider((req) => {
    seen.push(`${req.system ?? ""}\n${req.messages.map((m) => m.content).join("\n")}`);
    return JSON.stringify({ summary: "Loads b.", walkthrough: [{ path: "src/a.js", summary: "loads b" }], findings });
  });
  const gateway = new Gateway({ providers: new Map([["fake", provider]]), config: { orgs: {}, fallback: { provider: "fake", apiKey: "k", model: "m" } } });
  return { reviewer: new Reviewer({ gateway }), seen };
}

/** The control-plane's slot, in memory, deciding with the same function it uses. */
function slots() {
  let run: ReviewRun | undefined;
  const client: RunClient = {
    async claim(_ref, req) {
      const o = decideClaim(run, req);
      if (o.decision === "claimed") run = o.run;
      return o;
    },
    async touch() {},
    async beginPosting(_ref, id) {
      if (run?.runId === id) run = beginPosting(run);
    },
    async finish(_ref, id, status, reason) {
      if (run?.runId === id) run = finishRun(run, status, reason);
    },
    async stillMine(_ref, id) {
      return run?.runId === id && ["queued", "running", "posting"].includes(run.status);
    },
    async failForHead() {},
  };
  return { client, current: () => run, hold: (r: ReviewRun) => (run = r) };
}

function ledger() {
  let stored: PrLedger = { entries: [], reviewsUsed: 0 };
  const client: LedgerClient = {
    fetch: async () => ({ ledger: coerceLedger(JSON.parse(JSON.stringify(stored))), known: true }),
    save: async (_ref, l) => {
      stored = l;
      return true;
    },
  };
  return { client, get: () => stored };
}

test("a job from another host does not change the client for the jobs after it", async () => {
  const github = new FakeGitHubClient({ diff: DIFF });
  const gitlab = new FakeGitHubClient({ diff: DIFF, platform: "gitlab", capabilities: GITLAB_CAPABILITIES });
  const handler = makeReviewHandler({ github, platforms: { gitlab }, reviewer: reviewer().reviewer });

  await handler(job({ platform: "gitlab" }));
  await handler(job());
  await Promise.all([handler(job({ platform: "gitlab", head_sha: "h2" })), handler(job({ head_sha: "h2" }))]);

  assert.equal(gitlab.submissions.length, 2);
  assert.equal(github.submissions.length, 2, "GitHub reviews went on after a GitLab one");
});

test("each step is given the host the job came from, and the workspace that connected it", async () => {
  const github = new FakeGitHubClient({ diff: DIFF });
  const gitlab = new FakeGitHubClient({ diff: DIFF, platform: "gitlab", capabilities: GITLAB_CAPABILITIES });
  const used: Array<[string, unknown, string | undefined]> = [];
  await makeReviewHandler({
    github,
    platforms: { gitlab },
    reviewer: reviewer().reviewer,
    gate: async () => ({ enabled: true, org: "My Workspace" }),
    deepReview: async (i) => {
      used.push(["deep", i.client, i.ref.workspace]);
      throw new Error("only the wiring matters here");
    },
    verify: async (findings, ref, _org, _t, _v, client) => {
      used.push(["verify", client, ref.workspace]);
      return { surfaced: findings, suppressed: [], verifiedCount: 0, costUsd: 0 };
    },
    indexGraph: async (ref, _org, client) => {
      used.push(["index", client, ref.headSha]);
      return null;
    },
  })(job({ platform: "gitlab" }));

  assert.deepEqual(used.map(([step, client]) => [step, client === gitlab]), [["deep", true], ["verify", true], ["index", true]]);
  assert.equal(used[0][2], "My Workspace");
  assert.equal(used[2][2], "basesha", "the graph is built from the target branch, not from an unmerged change");
});

test("the slot is given back however a review ends", async () => {
  const held = slots();
  // Nothing to review: every file is excluded.
  await runReview(job(), {
    github: new FakeGitHubClient({ diff: DIFF }), reviewer: reviewer().reviewer, runs: held.client,
    reviewConfig: async () => ({ ...DEFAULT_REVIEW_CONFIG, pathFilters: { include: [], exclude: ["**"] } }),
  });
  assert.equal(held.current()?.status, "completed");

  await runReview(job({ head_sha: "h2" }), { github: new FakeGitHubClient({ diff: DIFF }), reviewer: reviewer().reviewer, runs: held.client }, { mode: "summary" });
  assert.equal(held.current()?.status, "completed");

  await assert.rejects(() =>
    runReview(job({ head_sha: "h3" }), { github: new FakeGitHubClient({ diff: DIFF, failPostReview: true }), reviewer: reviewer([]).reviewer, runs: held.client }),
  );
  assert.equal(held.current()?.status, "failed");
});

test("self-healing an automatic review is not turned away as a duplicate of itself", async () => {
  const provider: LLMProvider = {
    name: "google",
    async complete(req) {
      if (req.model === "gemini-old") throw new Error('google: HTTP 404 : {"error":{"message":"models/gemini-old is not found"}}');
      return { text: JSON.stringify({ summary: "ok", findings: [] }), model: req.model, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const gateway = new Gateway({ providers: new Map([["google", provider]]), config: { orgs: {}, fallback: { provider: "google", apiKey: "k", model: "gemini-old" } } });
  const github = new FakeGitHubClient({ diff: DIFF });
  await makeReviewHandler({
    github, reviewer: new Reviewer({ gateway }), runs: slots().client,
    suggestModels: async () => ["gemini-new-flash"], saveModel: async () => true,
  })(job());
  assert.equal(github.submissions.length, 1);
});

test("a push that lands while the last review is posting waits for it", async () => {
  const held = slots();
  const at = new Date().toISOString();
  held.hold({ runId: "other", headSha: "h0", status: "posting", startedAt: at, updatedAt: at });
  const github = new FakeGitHubClient({ diff: DIFF });
  setTimeout(() => void held.client.finish({ org: "", repo: "", pr: 0 }, "other", "completed"), 20);
  const out = await runReview(job(), { github, reviewer: reviewer().reviewer, runs: held.client, postingRetry: { attempts: 50, delayMs: 5 } });
  assert.equal(out.skipped, undefined);
  assert.equal(github.submissions.length, 1);
});

test("asking for help does not un-pause a pull request", async () => {
  const github = new FakeGitHubClient({ diff: DIFF });
  const handler = makeReviewHandler({ github, reviewer: reviewer().reviewer });
  await handler(command("pause"));
  await handler(command("help"));
  await handler(job());
  assert.equal(github.submissions.length, 0, "still paused");
  await handler(command("resume"));
  await handler(job());
  assert.equal(github.submissions.length, 1);
});

test("a resolved finding stays resolved until the code changes", async () => {
  const github = new FakeGitHubClient({ diff: DIFF });
  const book = ledger();
  const handler = makeReviewHandler({ github, reviewer: reviewer().reviewer, ledger: book.client });
  await handler(job({ head_sha: "h1" }));
  assert.equal(github.submissions[0].review.comments.length, 1);
  await handler(command("resolve"));
  await handler(job({ head_sha: "h2" }));
  assert.equal(github.submissions.at(-1)!.review.comments.length, 0, "the same finding on the same code");
  github.push(DIFF.replace("load(a)", "load(a, 2)"), {});
  await handler(job({ head_sha: "h3" }));
  assert.equal(github.submissions.at(-1)!.review.comments.length, 1);
});

test("a review that no longer blocks lifts the block it left", async () => {
  const github = new FakeGitHubClient({ diff: DIFF });
  const config = async () => ({ ...DEFAULT_REVIEW_CONFIG, requestChangesOnFail: true, failOn: ["high"] });
  await runReview(job({ head_sha: "h1" }), { github, reviewer: reviewer().reviewer, reviewConfig: config });
  assert.equal(github.submissions[0].review.event, "REQUEST_CHANGES");
  await runReview(job({ head_sha: "h2" }), { github, reviewer: reviewer([]).reviewer, reviewConfig: config });
  assert.equal(github.dismissed.length, 1);
});

test("a repository's own rules and settings file reach the review", async () => {
  const { reviewer: r, seen } = reviewer();
  const github = new FakeGitHubClient({
    diff: `${DIFF}diff --git a/gen/x.js b/gen/x.js\n--- a/gen/x.js\n+++ b/gen/x.js\n@@ -1 +1 @@\n-a\n+GENERATED_CONTENT\n`,
    files: {
      "src/a.js": "const a = 1;\nconst b = load(a);\nreturn a;\n",
      ".cavix/rules/loads.md": "---\nname: no-unused-loads\napplies_to: [\"src/**\"]\n---\nEvery load() result must be used.",
      ".cavix.yaml": "tone: chill   # friendly\npathFilters:\n  exclude: [\"gen/**\"]\n",
    },
  });
  await runReview(job(), { github, reviewer: r });
  const primary = seen.find((s) => /Diff under review/.test(s))!;
  assert.match(primary, /Every load\(\) result must be used/);
  assert.match(primary, /relaxed and collegial/, "the tone the repository asked for");
  assert.ok(!seen.some((s) => s.includes("GENERATED_CONTENT")), "an excluded path never reaches a model");
});

test("a question is answered from the filtered diff", async () => {
  const github = new FakeGitHubClient({ diff: `${DIFF}diff --git a/secret/k.js b/secret/k.js\n--- a/secret/k.js\n+++ b/secret/k.js\n@@ -1 +1 @@\n-a\n+PRIVATE\n` });
  let given = "";
  await makeReviewHandler({
    github, reviewer: reviewer().reviewer,
    reviewConfig: async () => ({ ...DEFAULT_REVIEW_CONFIG, pathFilters: { include: [], exclude: ["secret/**"] } }),
    answer: async (_job, _ref, _org, _q, { diff }) => {
      given = diff;
      return "yes";
    },
  })(command("ask", "does this work?"));
  assert.match(given, /load\(a\)/);
  assert.doesNotMatch(given, /PRIVATE/);
});
