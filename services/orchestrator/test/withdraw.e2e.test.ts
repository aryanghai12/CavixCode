import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewJob } from "@cavix/core";
import { Gateway, FakeProvider, type GatewayConfigData } from "@cavix/gateway";
import { fileDigests, reconcile, EMPTY_LEDGER, type LedgerEntry, type PrLedger } from "@cavix/review-session";
import { FakeGitHubClient, Reviewer, runReview, type LedgerClient, type LedgerRef } from "@cavix/orchestrator";
import { staleScannerEntries } from "../src/workflow/withdraw.ts";

// Pull request #3, as it happened.
//
// An older Cavix scanned whole files and had no notion of a placeholder, so it
// flagged `apiKey: "byok-acme-DEMO"` in the orchestrator demo, on a line the
// pull request never touched, as a high-severity leaked key. The scanner was
// fixed. The ledger was not: the file's hunks never changed, so on every later
// review the finding was carried as "still open from earlier reviews", it held
// the merge, and on a manual "@cavixcode review" it was the only thing the
// review had to say.

const DEMO = [
  "import { Gateway } from './gateway';",
  "",
  "async function main() {",
  "  const config = {",
  '    orgs: { acme: { provider: "fake", apiKey: "byok-acme-DEMO", model: "m" } },',
  "  };",
  "  const testGen = (finding) => {",
  "    if (finding.title === 'SQL injection') return exploit();",
  "    return unsupported();",
  "  };",
  "  return new Gateway(config, testGen);",
  "}",
  "",
].join("\n");

const PATH = "services/orchestrator/src/demo.ts";

/** The PR's diff: it changes the test generator (lines 7-10), never line 5. */
const DIFF = [
  `diff --git a/${PATH} b/${PATH}`,
  `--- a/${PATH}`,
  `+++ b/${PATH}`,
  "@@ -6,5 +6,7 @@ async function main() {",
  "   };",
  "-  const testGen = () => exploit();",
  "+  const testGen = (finding) => {",
  "+    if (finding.title === 'SQL injection') return exploit();",
  "+    return unsupported();",
  "+  };",
  "   return new Gateway(config, testGen);",
  " }",
  "",
].join("\n");

/** What the old scanner wrote, before entries carried a rule id. */
function staleSecret(): LedgerEntry {
  return {
    fingerprint: "deadbeefdeadbeef",
    path: PATH,
    line: 5,
    severity: "high",
    category: "security",
    title: "Hardcoded API key/secret",
    body: "A value matching a generic-api-key pattern is committed in source. Rotate it and load secrets from the environment or a secret manager instead.",
    firstSeenSha: "b1420e2",
    firstSeenAt: "2026-11-17T06:11:59Z",
    lastSeenSha: "b1420e2",
    lastSeenAt: "2026-12-01T08:35:25Z",
    timesReported: 3,
    // Byte-identical to the current diff: under the digest rule alone it can
    // never clear.
    fileDigest: fileDigests(DIFF).get(PATH)!,
    state: "open",
  };
}

function job(head: string): ReviewJob {
  return {
    schema_version: "1",
    idempotency_key: `k-${head}`,
    delivery_id: `d-${head}`,
    org: "acme",
    repo: "acme/cavix",
    repo_id: 1,
    pr_number: 3,
    action: "synchronize",
    head_sha: head,
    base_sha: "base",
    installation_id: 1,
    priority: 100,
    title: "fix(demo): prevent incorrect execution proof attribution",
    author: "dev",
    enqueued_at: new Date().toISOString(),
  };
}

function memoryLedger(initial: PrLedger): LedgerClient & { state: PrLedger } {
  const it = {
    state: initial,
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

function reviewer(judge: "confirmed" | "rejected" = "confirmed") {
  const provider = new FakeProvider((req) => {
    if ((req.system ?? "").includes("verification judge")) {
      const ids = [...req.messages[0].content.matchAll(/### Finding (\d+):/g)].map((m) => Number(m[1]));
      return JSON.stringify({ verdicts: ids.map((id) => ({ id, verdict: judge, reason: "line 5" })) });
    }
    // A clean pull request: the reviewer finds nothing new.
    return JSON.stringify({ summary: "Restricts execution proof to the SQL injection finding.", findings: [] });
  });
  const config: GatewayConfigData = { orgs: { acme: { provider: "fake", apiKey: "k", model: "m" } } };
  return new Reviewer({ gateway: new Gateway({ providers: new Map([["fake", provider]]), config }) });
}

test("PR #3: a stale scanner finding on an untouched demo placeholder is withdrawn, not carried", async () => {
  const ledger = memoryLedger({ ...EMPTY_LEDGER, entries: [staleSecret()], reviewsUsed: 3, lastHeadSha: "b1420e2", lastBaseSha: "base" });
  const github = new FakeGitHubClient({ diff: DIFF, headSha: "b1420e2", files: { [PATH]: DEMO } });

  const out = await runReview(job("b1420e2"), { github, reviewer: reviewer(), ledger });

  assert.equal(out.carriedCount, 0, "nothing is carried");
  const body = github.lastReview()!.body;
  assert.doesNotMatch(body, /Still open from earlier reviews/);
  assert.match(body, /\*\*No actionable comments were generated in the recent review\.\*\*/);
  assert.match(body, /~~Hardcoded API key\/secret~~ in `services\/orchestrator\/src\/demo\.ts` \(withdrawn/);
  assert.equal(ledger.state.entries[0].state, "resolved");
  assert.equal(ledger.state.entries[0].resolution, "withdrawn");
  assert.doesNotMatch(github.lastCheckRun()?.title ?? "", /still open/);
});

test("a real leaked key on an added line is not withdrawn", async () => {
  const leaked = DEMO.replace('apiKey: "byok-acme-DEMO"', 'apiKey: "sk_live_9fQ2xL7pR4mZ8vK1"');
  const diff = [
    "diff --git a/src/config.ts b/src/config.ts",
    "--- a/src/config.ts",
    "+++ b/src/config.ts",
    "@@ -4,3 +4,3 @@",
    "   const config = {",
    '-    orgs: {},',
    '+    orgs: { acme: { provider: "fake", apiKey: "sk_live_9fQ2xL7pR4mZ8vK1", model: "m" } },',
    "   };",
    "",
  ].join("\n");
  const entry: LedgerEntry = { ...staleSecret(), path: "src/config.ts", ruleId: "secret/generic-api-key" };
  const stale = await staleScannerEntries([entry], () => leaked, diff);
  assert.equal(stale.size, 0, "today's scanner still raises it on a line the PR adds");
});

test("a model-raised finding the judge refutes on re-check is withdrawn; one it confirms stays open", async () => {
  const modelEntry: LedgerEntry = {
    ...staleSecret(),
    fingerprint: "feedfacefeedface",
    line: 8,
    category: "correctness",
    title: "Unsupported findings crash the generator",
    body: "testGen throws for anything but SQL injection.",
  };
  for (const [verdict, expected] of [["rejected", "resolved"], ["confirmed", "open"]] as const) {
    const ledger = memoryLedger({ ...EMPTY_LEDGER, entries: [modelEntry], reviewsUsed: 1, lastHeadSha: "b1420e2", lastBaseSha: "base" });
    const github = new FakeGitHubClient({ diff: DIFF, headSha: "b1420e2", files: { [PATH]: DEMO } });
    await runReview(job("b1420e2"), { github, reviewer: reviewer(verdict), ledger });
    assert.equal(ledger.state.entries[0].state, expected, `judge said ${verdict}`);
  }
});

test("reconcile: a withdrawn entry resolves even when its file is byte-identical", () => {
  const entry = staleSecret();
  const folded = reconcile({
    prior: { ...EMPTY_LEDGER, entries: [entry] },
    findings: [],
    diff: DIFF,
    headSha: "b1420e2",
    withdrawn: new Set([entry.fingerprint]),
  });
  assert.equal(folded.carried.length, 0);
  assert.equal(folded.resolved[0].resolution, "withdrawn");

  const kept = reconcile({ prior: { ...EMPTY_LEDGER, entries: [entry] }, findings: [], diff: DIFF, headSha: "b1420e2" });
  assert.equal(kept.carried.length, 1, "without a withdrawal the digest rule still carries it");
});

test("a CI trend wrongly stored as a finding is cleared without being called resolved", async () => {
  // The review after the fix above stored "CI pipeline "ci" is 83% slower" as
  // an open finding. Its title changes with the percentage, so every review
  // would mint another and carry the last.
  const trend: LedgerEntry = {
    ...staleSecret(),
    fingerprint: "c1c1c1c1c1c1c1c1",
    path: ".github/workflows/ci.yml",
    line: 1,
    severity: "medium",
    category: "performance",
    title: 'CI pipeline "ci" is 83% slower than it was',
    body: "The last 10 runs of ci averaged 159184m 10s.",
    fileDigest: "",
  };
  const ledger = memoryLedger({ ...EMPTY_LEDGER, entries: [trend], reviewsUsed: 4, lastHeadSha: "b1420e2", lastBaseSha: "base" });
  const github = new FakeGitHubClient({ diff: DIFF, headSha: "b1420e2", files: { [PATH]: DEMO } });
  const out = await runReview(job("b1420e2"), { github, reviewer: reviewer(), ledger });
  assert.equal(out.carriedCount, 0);
  assert.equal(ledger.state.entries[0].state, "resolved");
  assert.doesNotMatch(github.lastReview()!.body, /83% slower|Resolved since/);
});
