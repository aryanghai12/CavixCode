# Cavix Architecture

This document explains the **why** behind each seam, not just the what. It grows
with the system. Phase 0 covers Stages 0 and 1 of the 13-stage pipeline.

Sections are kept in the order they were written, so a "Phase 0" heading describes what
that phase set out to do. Where the product has since moved on, the text says so.

## Guiding invariants

1. **Prove, don't guess.** The product's moat is execution-grounded verification
   (Stage 10). Every design choice upstream exists to feed a *verifier* with
   enough context to reproduce and confirm a finding. Phase 0 builds the spine
   that later carries the verifier.
2. **Interfaces at every external boundary.** Redis, Postgres, GitHub, and the
   LLM provider are all reached through a port (interface) with at least two
   implementations: a real one and an in-process fake. This is what lets unit
   tests run with zero infrastructure and lets us swap BullMQ→Temporal,
   Docker→Firecracker, Anthropic→GPT without touching business logic.
3. **BYOK on every path.** No code path may hardcode a provider key. Keys are
   resolved per-org from config at request time and the *key identity* (never
   the secret) is logged for cost attribution.
4. **Never log secrets.** Webhook secrets, API keys, and tokens are redacted at
   the boundary. Structured logs carry IDs, not credentials.

## Data flow (Phase 0)

```
GitHub ──pull_request webhook──▶ [Stage 0: edge, Go]
                                   │  verify HMAC (constant-time)
                                   │  normalize → canonical ReviewJob
                                   │  dedupe via idempotency key
                                   │  ACK 202 in <100ms  ◀── ack before work
                                   ▼
                          Redis Stream  cavix:reviewjobs   (durable buffer)
                                   │
                                   │  XREADGROUP (consumer group)
                                   ▼
                        [Stage 1: orchestrator, TS]
                          bridge ─▶ WorkflowEngine.submit(job)
                                   │
                                   ▼  durable workflow steps:
                          1. fetch diff          (GitHubClient port)
                          2. single LLM pass     (Gateway → LLMProvider port)
                          2c. PRE-MERGE GATE     (Stage 3c, off by default)
                               the org's plain-English rules, compiled to
                               deterministic checks over the added lines.
                               Violations join the findings as immutable facts.
                          3. VERIFY              (Stage 10: Verifier → Sandbox port)
                               fetch the real source, reproduce the bug by
                               running it, apply the fix, re-run, run the suite.
                               Disproven findings are dropped here.
                          4. write summary + walkthrough into the PR description
                          5. post the review: findings anchored to their lines,
                             each verified one carrying its sandbox transcript
                          6. RECORD to the control-plane (best-effort, last)
                               the dashboard, the accept/reject learning signal
                               and the proven-catches feed all read from this.
                               A failure here costs a dashboard row, never a review.
                                   │
                                   ├──────────────▶ control-plane  POST /api/reviews
                                   ▼
                          GitHub PR review  (verified-comment shape)
```

### Where the reader sees what (Stage 1 output surfaces)

Four surfaces, deliberately separated:

| Surface | Carries | Why there |
| --- | --- | --- |
| PR **description** | a short list of what the change brings | describes the PR itself and stays true until merge. Cavix owns only the block between its `<!-- cavix:summary:* -->` markers; the author's text is never touched |
| **Walkthrough** comment | what the change does, the changed files by purpose, a sequence diagram, review effort, title and description checks | one sticky comment, rewritten in place on every push |
| **Review** | how many comments are actionable, org rules, what is still open and what this push resolved, minor notes, impact, details | dated, and superseded by the next one |
| **Inline** comments | the explanation, the sandbox proof, the one-click suggestion, a prompt for a coding agent | anchored to the line at fault |
| **Dashboard** | every review, its findings, and the accept/reject control | what the org looks at between pull requests, and where the learning signal is captured |

If the description cannot be written (fork PRs, revoked permission), the summary
falls back into the review comment rather than being lost — which is why the
description update is attempted *before* the review is posted.

**House style for every GitHub surface** (`services/orchestrator/src/poster/poster.ts`):
the layout reviewers already know, with one fixed set of markers (`APPROVED_MARKERS`) for
severity, kind and proof. A test fails the build if anything outside that set is posted, and
emoji a model writes are stripped. Punctuation is plain ASCII throughout: `plain()` rewrites
em dashes, en dashes, smart quotes and ellipses out of everything the model wrote, because
that typography is what makes a comment read as machine-written.

## Why a Redis Stream *between* Stage 0 and Stage 1

The edge's only job is to absorb a webhook burst and acknowledge fast (under 100ms
when Redis is healthy, and never more than five seconds),
so GitHub never times out or retries us into a thundering herd. It must not block
on the (slow, LLM-bound) review. A Redis **Stream** (not a plain list) gives us:

- **Durability + replay**: `XADD` persists; a consumer group (`XREADGROUP`)
  tracks per-message acks, so a crashed orchestrator resumes from the pending
  entries list instead of dropping jobs.
- **Backpressure & priority**: the stream is the natural place to later attach
  the Stage 0 *priority* queue (security PRs jump the line).
- **Clean stage boundary**: the edge knows nothing about how work is run. The
  orchestrator's `bridge` consumer is the *only* component that reads the stream
  and hands jobs to the workflow engine, so swapping BullMQ for Temporal is a
  one-file change behind `WorkflowEngine`.

## The `WorkflowEngine` port (BullMQ now, Temporal later)

Stage 1 must be *durable* — survive process restarts, retry transient failures,
and be observable. Temporal is the production target, but it is heavy for an
MVP. We define a minimal `WorkflowEngine` interface (`submit`, `worker`,
ret/ backoff semantics) and implement it twice:

- `InlineEngine` — runs the workflow synchronously in-process. Used by tests and
  the eval harness so the full review path is exercised with no broker.
- `BullMqEngine` — Redis-backed durable queue with retries/backoff for the MVP.

`TemporalEngine` will implement the same port in a later phase. Because the
review workflow is written against the port (not BullMQ), that swap does not
touch Stages fetch/LLM/post.

## The Gateway (Stage 8 seam) and BYOK

All model calls go through one `Gateway`. It:
- resolves the **per-org key** (BYOK) from config — never a global key;
- routes to an `LLMProvider` implementation (`anthropic` default, `fake` for
  tests/eval, pluggable to GPT/Gemini/open models);
- logs **tokens in/out and computed cost** per request, attributed to the org
  and the key identity (a non-secret fingerprint), satisfying Stage 13 cost
  accounting from day one.

Single-model in Phase 0, but the routing seam (cheap triage vs. frontier
reasoning) is where the Stage 8 ensemble will plug in.

## Testing strategy

- **Hermetic unit tests** (default): every external dependency faked in-process.
  `go test ./...` and `npm test` pass with no Docker, no network.
- **Gated integration tests**: real Redis/Postgres/GitHub/Anthropic exercised
  only when the corresponding env var is set (e.g. `REDIS_URL`,
  `CAVIX_GITHUB_TOKEN`, `ANTHROPIC_API_KEY`). CI runs the hermetic set.
- **Eval as a first-class gate**: `eval/` measures precision/recall/F1 over
  gold-labeled PRs so review *quality* is a number we can regress against, not a
  vibe.

## Security posture (Phase 0 scope)

- Webhook authenticity: HMAC-SHA256 verified in **constant time** before the
  body is parsed or trusted.
- Secret hygiene: keys/secrets/tokens never enter logs; only IDs and key
  fingerprints do.
- Least trust: the edge treats every field of the payload as hostile and
  normalizes to a strict canonical schema before anything downstream sees it.
- (Stage 2 untrusted-code sandboxing arrives with the verifier; Phase 0 does not
  execute repo code.)

## Phase 0 acceptance → where it lives

| Acceptance criterion | Satisfied by |
|----------------------|--------------|
| Opening a PR posts a review comment in ~60s | `runReview` workflow (`services/orchestrator/src/workflow/reviewWorkflow.ts`); demonstrated by `npm run demo` (~2ms) and the stream→bridge→post e2e test |
| Eval prints precision/recall/F1 on the seed set | `eval/run.ts` + `eval/src/metrics.ts`; 10 PRs under `eval/datasets/seed/` |
| BYOK: swapping the org key changes which key is billed | `packages/gateway` (`resolveOrgConfig` + `keyFingerprint`); test "BYOK: swapping an org's key changes which key is billed" |
| Tests pass; docs accurate | `go test ./...` + `npm test`; this file + `CHANGELOG.md` |

## Eval as a quality gate

`eval/` scores predicted findings against gold issues by location (same file,
within a small line tolerance), reporting precision, recall, F1, and
false-positive rate, micro-averaged across PRs. It runs in **fixture** mode
(deterministic predictions bundled per PR — what CI gates on) or **live** mode
(the real `Reviewer` through the BYOK gateway, when a key is present). The CI job
fails if aggregate F1 drops below `EVAL_MIN_F1`, so review quality is a tracked
number, not a vibe — the foundation the later proof/verification stages must
improve.

## Phase 1 — context-aware review (Stages 2,3,3c,4,7,8,9)

Phase 1 turns the diff-only reviewer into a context-aware one. The data flow that
the diff now travels:

```
diff ─▶ [Stage 4 CodeIndex] blast radius (changed symbols + cross-file callers)
     ├─▶ [Stage 3 deterministic] secrets + SAST + 24 linters  ─┐
     ├─▶ [Stage 3c policy gate (opt-in)] immutable findings   ─┤
     └─▶ [Stage 7 context] caller snippets + discussions +     │
          embeddings, cheap-model compressed, budgeted  ─▶     │
            [Stage 8 ensemble] 7 agents ∥ (cited evidence) ─▶  │
                                       [Stage 9 adjudication] ◀─┘
                                          dedupe·vote·threshold
                                          (immutable always survive)
                                                 │
                                                 ▼  posted review + dashboard
```

### How graph retrieval improved recall (the required explanation)

A diff-only reviewer sees only the changed lines, so any bug that is wrong *in
light of another file* is invisible to it — e.g. tightening `validateToken`'s
contract in `auth.ts` is only a defect because `handleLogin` in `routes.ts` calls
it the old way. Stage 4 builds a whole-repo call graph and `blastRadiusFromDiff`
projects the change onto it to find the **transitive callers across files**.
Stage 7 then pulls those callers' code into the prompt. So the security /
api-breaking agents are given the exact other-file evidence they need to make the
catch; without it they would abstain. Embeddings add a second, complementary
retrieval channel for related code that has no direct call edge. Concretely on the
eval set this lifted **recall 81.8% → 100%** and **F1 81.8% → 95.7%**: the new
true positives are precisely the cases that needed reasoning + cross-file context
(path traversal, missing await, off-by-one, the cross-file break) that a single
diff-only pass missed.

### Why the optional policy gate is structurally non-bypassable (the required explanation)

When an org enables the gate, its findings are non-bypassable by *construction*,
not by policy:

1. **They never enter the LLM path.** `PolicyEngine.evaluate` runs deterministic
   rules over the code/graph and emits findings directly. No model is asked
   whether they are real, so no model can argue them away.
2. **They are tagged `immutable: true`.** The adjudicator (Stage 9) has a hard
   invariant: immutable findings are partitioned out *before* clustering and are
   never thresholded, merged, or dropped — they are concatenated to the survivors
   verbatim. There is no code path in which an LLM (or a low confidence score)
   removes one. The adjudicator tests assert exactly this.
3. **Posting includes them unconditionally.** They reach the PR regardless of the
   ensemble's opinion.

And when the gate is OFF (the default), there simply are no immutable findings, so
nothing is force-passed — adjudication proceeds normally. The gate is a generic,
org-owned governance mechanism (e.g. "every endpoint needs an auth check"), not an
OWASP/security product, and most orgs will leave it off.

### Stage 4 persistence (in-memory now, Postgres later)

`CodeIndex` is in-memory in Phase 1 but its shape mirrors the production schema:
a `symbols` table (id, name, path, line, kind, language), an `edges` table
(caller_id, callee_id), and `pgvector` embeddings keyed by symbol/file. The
`Parser` port lets tree-sitter / stack-graphs replace the heuristic parsers, and a
`PostgresGraphStore` would back the same query methods — the same isolation
strategy used for Redis/sandbox elsewhere.

## Phase 2 — the differentiators (Stages 10, 5, 6, 12)

### Stage 10 verification — the moat (how one verification flows)

The verifier slots between the ensemble (Stage 8) and adjudication (Stage 9):

```
finding ─▶ shouldVerify? (skip facts + trivial nits; verify high-impact/security/confident)
   │ yes
   ▼
provision sandbox (network=none, cpu/mem/pids caps, ephemeral)
   ▼ write repo files + generate test (failing repro, or PoC exploit for security)
run test (pre-fix) ──▶ reproduced?  (correctness: test FAILS; security: exploit PASSES)
   │ no  → UNVERIFIED  → SUPPRESS (proven false alarm)
   │ yes
   ▼ apply suggested fix → re-run test → run existing suite
VERIFIED (reproduced; fix resolves it; suite green) → SURFACE with proof
   ▼ destroy sandbox (no residual code)
```

The status drives surfacing: by default only VERIFIED findings (plus deterministic
and policy facts) reach the PR; findings proven not to reproduce are dropped. This
is why Cavix's comments are facts: each non-trivial one was reproduced in an
isolated sandbox. The two-backend sandbox rule still holds — verification only ever
touches the `Sandbox` port, so Docker/Firecracker/Cloudflare are interchangeable.

Two details that decide whether the proof is honest:

- **The generated test is removed before the suite runs.** Otherwise the repo's
  suite is judged on a test Cavix wrote — and an exploit PoC is *supposed* to
  fail once the fix lands, so every security verification would report "the
  suite broke".
- **The proof is structured data, not prose.** The verifier stamps
  `Finding.verification` (status, steps, exit codes, reason); the PR comment, the
  dashboard and the IDE each render it their own way. Nothing downstream has to
  parse a sentence to know whether something was proven.

Wiring it into Stage 1 needs one thing only the orchestrator can do: **fetch the
real source**. A diff is not runnable code, so `makeVerifyStep` reads each file a
finding points at (plus the project manifest) at the reviewed commit before
handing the sandbox something to run. It is best-effort throughout — if the
sandbox is down or no toolchain is recognised, the review still posts, just
without receipts. Verification never gates the review; it gates the *claim*.

### Stage 5 cross-repo impact (how one trace flows)

Repos are ingested once: contracts (OpenAPI/proto/GraphQL/package metadata) →
**provided** interfaces; source → **consumer** call sites. A PR that edits a
contract file is diffed to find which interfaces changed, then consumer edges are
walked to other repos. Example: editing `GET /orders/{id}` in `orders-api` →
`checkout` (`src/checkout.js:4`) and `billing` (`src/invoice.js:1`) with the exact
`fetch(...)` lines. This is the downstream-impact differentiator a single-repo
reviewer structurally cannot produce.

### Stages 6 + 12 — prediction and learning

Stage 6 correlates a PR's touched functions with historical CI/CD benchmarks
(ClickHouse in prod) and warns on measured or predicted regressions, optionally
running the affected benchmark in the sandbox.

### Stage 13 — why the retention proof is shaped like this

Three decisions, each made against a more obvious alternative:

1. **A check that can come back false, per backend.** The first version asked
   whether `sandbox.workdir` still existed on the host. Real on the Local
   backend; meaningless on Docker, where the workdir is `/work` inside a
   container and no host path was ever created, so the check looked, found
   nothing, and reported clean. On the only backend a customer runs, the proof
   verified nothing. Docker now asks the daemon whether the container is still
   listed, and a backend with nothing inspectable reports `unverifiable` rather
   than a pass. **"We could not check" and "we checked and it was gone" are
   different claims**, and the artefact is worthless the moment they are merged.

2. **The hook lives on the per-review `VerifyContext`, not on the `Verifier`.**
   A `Verifier` is built once at boot and shared by every review this
   orchestrator runs concurrently, so a hook held there would file one
   customer's sandboxes under another customer's retention proof. It also has to
   be a hook at all because the verifier provisions a sandbox PER FINDING:
   wrapping the whole review in one sandbox (which is what `ZeroRetention`
   does, for the air-gapped demo) would mean restructuring the verifier around
   the shape the proof wants rather than the shape the work needs.

3. **The artefact carries counts and sentences, never paths.** A retention proof
   containing a workspace path from the machine that read a customer's private
   repository is itself a retention problem, and the kind that survives in a
   database for years because nobody classified it as data. A residual path goes
   to the operator's log, where it is needed to fix the problem; the record gets
   a count. The control-plane narrows the payload on arrival and RECOMPUTES the
   verdict rather than trusting it, because a caller that could assert "proven"
   over checks that do not support it could manufacture the one claim the
   artefact exists to make.

It fails soft, like every other stage: a check that throws costs its entry, and a
violation is logged and recorded but does not fail the review. The review is
already on the pull request; a broken cleanup is our problem to fix and the
customer's to be told about, and failing their review helps neither.

### Stage 11 — why the platform port is one whole interface

`ReviewPlatform` (`services/orchestrator/src/github/client.ts`) has ~18 methods
and every backend implements all of them. The tempting alternative is a small
core plus optional methods for the things GitLab, Bitbucket and Azure DevOps do
not have, and it is worse for two reasons:

1. **It puts a `?.` and a fallback at every call site.** Eight of them, each with
   its own quiet decision about what to do instead, which is eight places for the
   degraded path to be wrong in a way nobody notices.
2. **The interface already encoded absence.** `createCheckRun` returns 0,
   `listTree` and `listWorkflowRuns` return `[]`, `dismissReview` swallows a
   refusal. Those are not GitLab accommodations: GitHub refuses all of them
   routinely, because a PAT cannot write a check run and nobody can dismiss a
   COMMENTED review. Every caller has handled the absent case since Phase 0.

So the only thing genuinely missing was a way to state which are real, and that
is `capabilities`. It exists so the PRODUCT can say what it cannot do, not so the
code can branch: the workflow branches on a capability in exactly two places
(skip reactions, and do not claim a block that cannot happen), and both of those
change what a human is told rather than what the pipeline computes.

### Stage 11 — why Azure DevOps needed a differ, and what that cost

Four of the five hosts hand Cavix a unified diff. Azure's `diffs/commits` returns
a list of CHANGED PATHS and a change type, with no content at all, so on Azure
the diff is produced locally from the two versions of each file.

That is not a detail, because everything downstream treats the diff as exact.
`commentableLines` decides which lines an inline comment may anchor to and every
platform rejects an anchor that is not in the diff. A finding's line number is
where a human is sent. The sandbox reproduces a bug at a coordinate that came
from it. An approximate diff does not fail: it silently moves findings onto lines
they do not belong to, and nothing in the system can tell that it happened.

So `packages/differ` is Myers' published algorithm (exact and minimal), verified
line for line against `git diff --no-index -U3` on the cases that break a naive
one: adjacent and distant hunks, added and deleted files, a file with no trailing
newline, a reindent, and a file of repeated lines. And it is BOUNDED: past an
edit budget, a line budget, or on binary content it REFUSES, and the file is left
out of the review and **named on it** through `ReviewPlatform.diffLimitations`.

The alternative is a heuristic that is usually right, and the reason it is not
acceptable is the same reason the Scope module never states an unmeasured number:
a review that quietly skipped two files is claiming coverage it does not have,
and the first fabricated claim a customer catches costs us all the others.

Two capabilities are declared false on Azure and both are refusals rather than
gaps. There is no bot-blocking review, because a bot can only vote on a pull
request it was added as a reviewer to; blocking is a pull request status a branch
policy can require, exactly as on GitLab. And `commandsAllowed` returns false,
because answering "may this arbitrary user push here?" needs Graph or
Security-namespace scopes a review bot has no business holding. Bitbucket, Cloud
and Data Center, refuse commands for the same reason. **A command path that
cannot check permission is an open door**, and this codebase has shipped one of
those once already.

The rule this encodes: **a platform that cannot do something says so on the
review.** A GitLab review that was quietly less than a GitHub one, with nobody
told why, is the failure mode this codebase exists to avoid. The specific case
that matters is blocking: GitLab has no bot review that can hold a merge, so a
workspace with blocking switched on is told, in the verdict callout, that nothing
was gated and which commit status can gate it instead.

Credentials are the one place the platforms genuinely diverge. A GitHub App holds
a private key and mints a short-lived installation token per repository, so the
orchestrator stores no secret. GitLab has no equivalent, so a workspace's access
token is held in the control-plane, encrypted, and fetched per review — per
workspace and not per deployment, because one shared token would read every
customer's repositories.

### Stage 12 — why the loop is closed where it is

Stage 12 turns a workspace's accept/reject history into a per-category confidence
bar and feeds it to Stage 9's `adjudicate()`. Three seams decide whether that is
honest or merely plausible:

1. **It is derived from the confidence distribution, not the accept rate.** The
   threshold acts on confidence; an accept rate does not mention it. A team that
   rejects a category whose findings all arrived at 0.9 cannot be helped by a
   confidence threshold, and a calibration that moves the bar anyway suppresses
   the accepted findings at the same rate. So each bar is the lowest cut that
   would have held back most of that category's rejections while costing almost
   none of its accepts, and when no such cut exists the bar does not move and the
   Learnings page says which of the four reasons applied. The refusal branch is
   the expected outcome on real data, not the error path.
2. **The control-plane computes it; the orchestrator consumes it.** Same split as
   the contract graph and CI history, for the same reason: the decisions live
   where Postgres is. It rides on the `/api/internal/orgs/:org/review-config`
   response the workflow already fetches once per review and caches, so closing
   the loop costs zero additional round trips per pull request. A second endpoint
   would have put a control-plane hop in front of every review in the deployment
   for a number that changes when a human clicks Accept.
3. **It tunes what the MODELS are trusted to say, and nothing else.** Stage 9's
   invariants are untouched: immutable policy findings are partitioned out before
   any threshold is read, and a cluster containing a deterministic finding
   survives whatever bar the workspace has learned. No volume of rejections can
   take a measured fact off a pull request.

### Stage 12's other half — why the same history moves the sandbox

The loop is now closed on both ends, and the second end is interesting because
the case where a threshold is useless is exactly the case where execution is not.

A threshold decides what a model is trusted to **say**. `verifyByCategory`
decides where proof is worth **spending**, and it is read off the same decisions,
on the same `review-config` call, so closing it cost zero additional round trips.

Two branches, and the first is the one that earns it:

1. **`"always"`.** When a workspace's accepts and rejects overlap at every
   confidence level, no bar separates them and Stage 9 correctly refuses to move
   one. That refusal is a statement about CONFIDENCE, not a shrug: what tells a
   real finding from a plausible one there is whether it reproduces. So the
   sandbox runs on that category, including on the findings the default gate
   would have skipped as nits.
2. **`"never"`.** When they accept essentially everything, a proof changes no
   decision they were going to make, and a sandbox run is the most expensive
   thing in a review.

Critical, high and security are proven regardless, because they are checked
before the learned policy is consulted. That line is load-bearing: their proof is
the product's own claim, and no volume of accepts is a reason to stop making it.
The policy also cannot suppress anything, only decide where proof is spent;
Stage 9's invariants are untouched, and a deterministic fact is never sent to a
sandbox that could add nothing to it.

Like the threshold, the policy arrives per review on the `VerifyContext` rather
than living on the `Verifier`, for the same reason the retention hook does: one
`Verifier` is built at boot and shared by every review this orchestrator runs
concurrently, and a policy held there would apply one customer's learned
behaviour to another customer's pull request.

### Why FP-rate drops and F1 rises across phases

On the eval set: linter-only (F1 77.8%, recall 63.6%) → Phase 0 diff-only LLM
(81.8%) → Phase 1 context + ensemble + deterministic (95.7%, FP-rate 8.3%) →
Phase 2 + verification (100%, FP-rate 0%). Phase 1's recall gain comes from graph
context; Phase 2's precision gain comes from verification suppressing the finding
that doesn't reproduce.

## Phase 3 — enterprise deployability (self-host, air-gap, governance)

### Air-gapped data flow (the required explanation)

In air-gapped mode Cavix runs entirely inside one Kubernetes namespace and makes
**zero outbound calls**. The orchestrator clones the PR commit into an isolated
sandbox, runs Stages 3–10 in-process, and sends context only to the in-cluster
self-hosted model (`cavix-model`, an OpenAI-compatible server). Two independent
layers prove nothing leaves:

1. **NetworkPolicy `cavix-default-deny-egress`** (`egress: []`, no `0.0.0.0/0`) —
   the CNI drops any internet-bound packet. A second policy permits only DNS and
   in-cluster services.
2. **`EgressGuard`** — with `CAVIX_AIRGAPPED=true`, both Node services replace the
   global `fetch` at startup (`enforceAirgap`) with one that reaches the model, the
   control-plane and the code hosts the operator named, and throws
   `EgressBlockedError` for anything else. The cloud providers are not registered at
   all. This catches the mis-configured URL; a dependency that opens a raw socket goes
   around it, which is what layer 1 is for.

`npm run airgap-demo` and `docs/compliance/AIR_GAPPED_DATA_FLOW.md` demonstrate
both layers: the in-cluster model is reached; anthropic/openai/github are blocked.

### Governance, retention, licensing

- **Identity**: SAML 2.0 SSO (signature/audience/validity/replay), SCIM 2.0
  provisioning → RBAC roles, and a hash-chained tamper-evident audit log. These are
  libraries (`packages/governance`): the control-plane has its own accounts, roles and
  invite links, and does not use them yet.
- **Zero-retention (Stage 13)**: the review runs in an ephemeral sandbox whose
  destruction is *verified* per review, and the verification is recorded as an
  attestation the customer can retrieve. See below.
- **Licensing**: offline Ed25519-signed licenses — entitlements (seats, features,
  air-gap) are signed and verified with no network, suitable for air-gapped sites.

### Policy graduation & legacy

The optional Stage-3c gate graduates into an org policy engine: admins write
plain-English rules (or a `STANDARDS.md`) that compile into deterministic,
immutable checks the ensemble cannot drop, with per-repo overrides — still off by
default. The analyzer/agents extend to COBOL, PL/SQL, C/C++, older Java/.NET, and
IaC with *located* findings; a modernization mode proposes migrations and runs
them through the **same Stage 10 verifier** before suggesting — so even a
migration is a proven fact, not a guess.

## Phase 4 — trusted automated engineer

Cavix goes from reviewer to engineer, but the moat is the leash: **every
autonomous action is Stage-10-gated and human-approvable.**

- **Verified fix-PR agent** (`packages/fixpr`): generates a candidate fix, runs it
  through the verifier (repro red → green, suite green), and opens a PR only if it
  passes — always a *draft* labeled `needs-human-approval`. There is deliberately
  no merge method. Unverifiable fixes are silently not proposed. This is the same
  "prove it before you speak" discipline applied to *acting*, not just commenting.
- **IDE local review** (`packages/ide`): the exact pipeline engine, run on the
  working tree before a PR exists, offline by default — so what you see in the
  editor is what Cavix would post.
- **Batch modernization** (`packages/batch`): the same per-change verification
  gate, fanned out across many files/repos with bounded concurrency; only verified
  migrations survive into human-approvable PRs.
- **Lenses** (`packages/lenses`): a marketplace of shareable rule/agent packs plus
  per-org confidence models, validated and composed into the pipeline.
- **ROI analytics** (`packages/analytics`): the action-rate / defects-caught /
  reviewer-hours-saved numbers, from an explicit model — the sales-motion metrics.

The through-line across all four phases: a finding, a fix, a migration, or an
auto-PR is only ever surfaced as a *proven fact* — verified in an isolated
sandbox — and a human always holds the merge button.

## What remains (post-Phase 4)

Stages 2–7 and 9–13 are stubbed by clean seams, not built: the sandbox
(`Stage 2`), deterministic pre-analysis and the optional policy gate (`Stage 3`),
the semantic/impact graphs (`4`/`5`), CI telemetry (`6`), RAG compression (`7`),
adjudication (`9`), execution-grounded verification (`10`), the feedback loop
(`12`), and teardown/zero-retention (`13`). The single-model reviewer is the
seam where the Stage 8 ensemble plugs in; the cost ledger is the start of
Stage 13. Crucially, the verifier (Stage 10) — Cavix's "prove it" moat — slots
between the review and post steps of the existing workflow without reshaping it.
