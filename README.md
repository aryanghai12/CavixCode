# Cavix

**AI code review that proves its findings before it speaks.**

Cavix is a bot you install on your GitHub organisation. When someone opens a pull
request, it reads the change, works out what could go wrong, and then does the
part most review tools skip: it runs the code in a locked-down sandbox to check
whether the bug it thinks it found is actually real. Anything it cannot reproduce
never gets posted as a fact. What lands on your pull request is a review with receipts.

It runs on your own servers if you want it to (including with no internet access
at all), and uses your own AI provider key so your code never touches ours.
It reviews **GitHub pull requests, GitLab merge requests, Bitbucket pull
requests** (Cloud and Data Center) **and Azure DevOps pull requests**. Every one
of those includes the self-managed and on-premises editions.

---

## New to this? Start here

A few terms used throughout, in plain English:

| Term | What it means |
|---|---|
| **PR** | Pull request. The GitHub page where someone proposes a code change and other people review it before it gets merged. |
| **Diff** | The list of lines a change adds and removes. This is what Cavix reads. |
| **Finding** | One problem Cavix reports, at one file and line, with a severity. |
| **Verified finding** | A finding Cavix reproduced by actually running the code. It wrote a failing test, ran it, watched it fail, applied its own suggested fix, and watched it pass. |
| **Sandbox** | A throwaway container with no network access where that code gets run. Nothing escapes it and nothing is kept afterwards. |
| **BYOK** | Bring Your Own Key. You paste your Anthropic, OpenAI or Google API key into the Cavix dashboard, and Cavix calls that provider as you. You pay them directly, and we never hold your key's spend. |
| **Air-gapped** | A deployment with no route to the public internet. Common in banks, defence and healthcare. Cavix runs there with a self-hosted model. |
| **Control plane** | The Cavix dashboard: where you connect repositories, set the review rules, and see past reviews. |
| **Orchestrator** | The service that does the actual reviewing, one pull request at a time. |

### Why "proves its findings" matters

Every AI reviewer produces false positives. A tool that is wrong often enough
gets muted, and a muted tool is worth nothing. So Cavix does not post a finding
just because a model was confident about it.

For a suspected bug, Cavix writes a test that fails only if the bug is real,
runs it in the sandbox, applies its suggested fix and runs it again. For a
suspected security hole, it writes a proof-of-concept exploit and tries it. If
the code turns out to be right, the finding is thrown away and the review says
how many were thrown away. If the bug does reproduce, the transcript goes on the
comment so you can check the work yourself, and the comment is marked
**Verified**.

Not everything can be run: a sandbox without the project's toolchain proves
nothing either way. Those findings are posted without the mark, never with it.

That is the whole pitch. Fewer comments, and the ones that claim proof have it.

---

## What a review actually looks like

Cavix writes to four places on a pull request, each with a different job.

### 0. The Checks box

The first thing that happens, before any model is called, is that Cavix appears
in the pull request's Checks box next to your CI, under the name `Cavix Review`.
It shows as running while the model reads the diff and the sandbox reproduces
what it found, then closes with the outcome:

```
Cavix Review   in progress   Reviewing this pull request
Cavix Review   success       Review complete. 2 actionable findings, highest critical, 1 verified by execution
```

Expand it and you get the count at each severity and a link to every finding.
The point is that nobody has to wonder whether Cavix is running. Silence means
the webhook never arrived, and the Checks box says so.

An org can mark `Cavix Review` a required check under branch protection to gate
merges on it. It concludes:

| Conclusion | When |
|---|---|
| success | The review posted and nothing you asked Cavix to block on failed |
| failure | You turned blocking on, and a pre-merge rule failed or a finding hit your blocking severity |
| neutral | Cavix could not finish (a bad key, a provider outage). GitHub counts neutral as passing |

That last row is on purpose. A red cross for a Cavix outage would mean an expired
API key silently blocks every merge in the org, so a run that never happened never
blocks anyone. The check title says plainly that no review was completed.

Check runs need a GitHub App with the `Checks: Read & write` permission. On a
deployment running a personal access token there is simply no row, and the review
posts exactly as normal.

### 1. The pull request description

Cavix owns a marked-off block inside the description and rewrites only that
block, so whatever the author wrote stays exactly as they wrote it. The block is
a short list of what the change brings, grouped by kind:

```markdown
## Summary by Cavix

* **New features**
  * Refunds now handle repeat Stripe deliveries.
* **Tests**
  * Added a regression test for a retried refund.
```

**No findings go here.** What a change does is durable: true on the first push
and still true at merge. What is wrong with it is not. The author pushes a fix,
and thirty seconds later a description that still says "1 critical" is lying to
everybody who opens the page. They cannot correct it either, because the block
belongs to Cavix.

### 2. The walkthrough comment

One comment, posted once and rewritten in place on every push:

- **Walkthrough:** what the change does, in a paragraph.
- **Changes:** the files grouped by purpose, one row per group.
- **Sequence Diagram(s):** how the changed files call each other, drawn natively
  by GitHub, when the change crosses more than one file.
- **Estimated code review effort:** 1 to 5, with minutes.
- **Pre-merge checks:** whether the title and description match the change.
- The list of commands.

If the description cannot be written, which happens on a fork or when somebody
revokes the permission, the summary folds in here instead of being lost.

### 3. The review comment

```markdown
**Actionable comments posted: 2**

> [!TIP]
> **Fix with Cavix:** comment `@cavixcode fix` and Cavix opens a draft pull request
> against this branch that applies 1 suggested fix, 1 of them already proven in the
> sandbox. Nothing is merged without you.
```

Below that, folded, and only when there is something in them: findings on lines
outside the diff, your organisation's rules, findings still open from earlier
reviews, what this push resolved, minor notes, CI trends, cross-repo impact, one
prompt covering every finding for an AI coding agent, and the review details
(model, commits, files read, what was analysed and what was verified).

A row whose stage did not run is left out rather than filled with something
plausible. One invented statistic is enough to make somebody stop believing the
proof claims, and the proof claims are the product.

### 4. Inline comments

The detail hangs on the line at fault:

````markdown
_🔒 Security_ | _🔴 Critical_ | _🔬 Verified_

**Refund amount is taken from the untrusted webhook body.**

A forged webhook body sets the refund amount, and nothing checks it against the
original charge.

▸ 🔬 Execution proof: the exploit ran in a sealed sandbox
    [repro]     node --test webhook.exploit.test.mjs → exit 0   exploit succeeded
    [suite]     node --test                          → exit 0   existing suite still green
▸ 📝 Committable suggestion
▸ 🤖 Prompt for AI Agents
````

---

## The output design rules

These are enforced in code, in [services/orchestrator/src/poster/poster.ts](services/orchestrator/src/poster/poster.ts),
and covered by tests. A review gets forwarded to people who never asked for it,
so it has to hold up as a document.

**One fixed set of markers.** The layout is the one reviewers already know, and
the symbols in it are Cavix's own:

| Severity | | Kind | |
|---|---|---|---|
| critical | 🔴 Critical | a bug | ⚠️ Potential issue |
| high | 🟠 Major | security | 🔒 Security |
| medium | 🟡 Minor | proven by execution | 🔬 Verified |
| low, info | 🔵 Trivial | minor notes | 🧹 Nitpick |

A test scans every surface Cavix posts and fails the build if any other symbol
appears, and emoji a model writes are stripped on the way out.

**A small badge strip, and only there.** Set `CAVIX_REVIEW_BADGES=off` for a
GitHub Enterprise whose image proxy cannot reach shields.io. Air-gapped mode
switches it off by itself.

**Plain punctuation.** No em dashes or en dashes anywhere, including in text the
model wrote. A `plain()` pass rewrites them along with smart quotes and ellipsis
characters.

---

## How it works

Thirteen stages, from webhook to posted review.

Two columns, because they are two different questions. **Built** means the code
exists and is tested. **Live** means it runs when a real pull request is opened.
They are not the same thing yet, and saying otherwise would be the first
dishonest claim in a product whose whole pitch is that it does not make those.

| # | Stage | Built | Live on a real PR |
|---|-------|:---:|---|
| 0 | Edge ingestion and concurrency (Go webhook receiver, priority queue) | yes | yes |
| 1 | Durable job orchestration (BullMQ today, Temporal-swappable) | yes | yes |
| 2 | Ephemeral sandbox provisioning, no network egress | yes | yes (Local, Docker, Cloudflare) |
| 3 | Deterministic pre-analysis: linters, SAST, secret scan | yes | **yes** |
| 3c | Optional org policy gate | yes | yes |
| 4 | AST plus intra-repo semantic graph | yes (heuristic parsers) | **yes**, over the changed files |
| 5 | Cross-repo and microservice impact graph | yes | **yes** |
| 6 | CI/CD telemetry and regression prediction | yes | **yes** |
| 7 | Context retrieval and compression | yes | **yes** |
| 8 | Multi-agent ensemble with model routing | yes (7 agents) | **yes** |
| 9 | Adjudication: dedupe, vote, calibrate, threshold | yes | **yes** |
| 10 | Execution-grounded verification: reproduce, PoC, fix-and-run | yes | **yes** |
| 11 | Synthesis and posting | yes | **yes**, GitHub, GitLab, Bitbucket (Cloud and Data Center) and Azure DevOps |
| 12 | Feedback and learning loop | yes | **yes**, per-category confidence bars AND where proof is spent, both from your own decisions |
| 13 | Teardown, zero retention, observability, cost accounting | yes | **yes**, teardown verified per review, plus cost accounting |

Stages 3 through 9 are composed by [packages/pipeline/](packages/pipeline/) and
run on every pull request. If any of it fails, the review falls back to a single
model pass over the diff rather than failing: `CAVIX_DEEP_REVIEW=off` makes that
fallback the permanent behaviour and roughly halves the model spend per review.

Stage 4 indexes the files this pull request changed, not the whole repository. A
full-repo index belongs to an onboarding job, not to a hot path that has to
answer while somebody is looking at the page.

The path a pull request takes:

1. GitHub sends a webhook to the Go edge service, which verifies the signature,
   drops duplicates and pushes a job onto a Redis Stream.
2. The orchestrator picks the job up and immediately opens the `Cavix Review`
   check run, so the pull request shows work in progress before anything slow
   starts. Then it fetches the diff and asks the control plane what this
   organisation's settings are.
3. If the owner enabled the policy gate, plain-English rules compile into
   deterministic checks and run over the changed files first. These are facts,
   not model output, so they skip the sandbox and cannot be dropped later.
4. The diff goes to the model through the BYOK gateway.
5. Every finding the model is confident about goes to the sandbox. Anything that
   fails to reproduce is dropped, and the count of dropped findings is stated on
   the review.
6. The summary is written into the pull request description and the walkthrough
   into its own comment. The findings go inline, on the lines at fault, with a
   review comment that counts them and carries what has no line of its own.
7. The check run closes with its conclusion and a link to the review.
8. The review is recorded on the dashboard, where accepting or rejecting a
   finding feeds the calibration loop.

Step 8 is not decoration. Once a workspace has ruled on enough findings, Cavix
works out the confidence bar its own decisions justify, per category, and Stage 9
uses that instead of the default on the next pull request. It only moves a bar
when the findings a team rejected actually sat at a different confidence from the
ones it accepted, because a threshold that cannot tell them apart would drop the
good findings at the same rate as the bad. The Learnings page shows every bar,
the decisions behind it, and why any category was left alone. A category can be
made quieter this way and never silenced: there is a ceiling, and a bad
fortnight ages out of the 90-day window on its own.

Cavix posts as a plain comment by default and never blocks a merge. Blocking is
off unless an owner turns it on, and even then it only escalates for a failing
policy rule or a finding at or above the severity they picked.

---

## GitLab

Cavix reviews merge requests on gitlab.com and on any self-managed CE or EE
instance. It is the same workflow, the same stages and the same output: the
orchestrator does not branch on platform anywhere.

Three things to set up:

| Where | What |
|---|---|
| Orchestrator | `CAVIX_GITLAB_URL` for a self-managed instance (default `https://gitlab.com`). `CAVIX_GITLAB=off` disables it |
| Edge | `CAVIX_GITLAB_WEBHOOK_SECRET`, and point a project (or group) webhook at the same `/webhook` URL with **Merge request events** and **Comments** ticked |
| Dashboard | Paste a GitLab access token under **Integrations**. It needs `api` scope on the projects you want reviewed |

The token is stored per workspace and encrypted, rather than one per deployment,
because a shared token would read every customer's repositories. GitHub needs no
equivalent: a GitHub App mints its own short-lived token per installation, which
is why that path asks you for nothing.

### What is different on GitLab, and how you are told

Cavix says what it cannot do rather than quietly doing less.

| | GitHub | GitLab |
|---|---|---|
| Status row | A check run, requirable under branch protection | A **commit status** named `Cavix Review`, requirable the same way |
| Acknowledgment | A reaction on your comment | An award emoji on your note |
| Blocking a merge | `Request changes`, which holds the merge button | **Not possible.** No bot review can hold GitLab's merge button |
| Clearing a stale review | Dismiss the blocking review, delete inline comments | Delete inline comments. There is no review to dismiss |
| CI history (Stage 6) | Actions runs, per workflow | Pipelines, which GitLab has one series of per project |

That third row is the one that matters. If you turn blocking on and Cavix is
reviewing a merge request, the review says so in the verdict callout and points
at the commit status, which *can* gate a merge. An owner who switched blocking on
and was never told it did not happen would believe there is a gate in front of
their default branch that does not exist, and that is a worse failure than the
missing feature.

Inline comments are posted one discussion at a time, because GitLab has no
atomic review object. If GitLab refuses an anchor (the line moved, the diff is
stale), that finding stays in the summary and only its anchor is lost.

## Quick start

You need Node 22.18 or newer, Go 1.26 or newer, and Docker for the local
Postgres and Redis.

```bash
# 1. Infrastructure
docker compose up -d

# 2. The Go edge service
cd services/edge && go test ./... && go run ./cmd/edge

# 3. Everything else
npm install
npm test        # more than a thousand tests, no infrastructure needed
npm run demo    # prints a full review with no API key and no network
```

`npm run demo` is the fastest way to see the output. It wires the real workflow
against in-process fakes, runs a real local sandbox, and prints the exact payload
that would go to GitHub.

Every unit test runs with zero infrastructure. Redis, Postgres, GitHub and the
model providers all sit behind interfaces with in-process fakes, and the tests
that need real infrastructure are gated behind environment variables.

### Other demos

| Command | What it shows |
|---|---|
| `npm run demo` | A full Phase 0 review, from webhook job to posted comment |
| `npm run phase1` | A cross-file catch and the policy gate |
| `npm run verify-demo` | A real bug reproduced plus a PoC exploit, in a real sandbox |
| `npm run orggraph-demo` | A cross-repo impact trace |
| `npm run airgap-demo` | Proof of no egress, an offline licence, and zero retention |
| `npm run phase4-demo` | A verified fix PR, an IDE review, and ROI numbers |
| `npm run eval` | Precision, recall and F1 across Phase 0, 1 and 2, side by side |
| `npm run eval:bench` | External benchmarks (SWE-bench, Defects4J, CVEFixes) |

---

## What an owner controls

All of this lives on the dashboard, under Review settings. The orchestrator
fetches it once per review and obeys. If the dashboard is unreachable, it falls
back to safe defaults rather than to "off": verification on, summary in the
description, blocking off.

| Setting | Default | What it does |
|---|---|---|
| Verify findings | On | Reproduce findings in a sandbox before posting, and drop the ones that fail |
| Summary location | Description | Whether the summary goes in the PR description or the walkthrough comment |
| Let Cavix request changes | Off | Post as Request Changes instead of a comment, which blocks merge on a protected branch |
| Blocking severities | critical | Which severities count as a failure while blocking is on |
| Pre-merge checks | Off | Plain-English org rules compiled into deterministic, non-bypassable gates |
| Summary | On | The plain-English description of the change |
| Changed-files table | On | The changed files grouped by purpose, in the walkthrough comment |
| Call-flow diagram | On | A Mermaid sequence diagram of how the changed files now call each other. Only appears when the change actually crosses files |
| Review effort | On | A 1 to 5 estimate, with minutes, of the human review left to do |
| Inline findings | On | Line-level comments. Turning this off moves every explanation into the review comment |
| Verification proof | On | The sandbox transcript, commands and exit codes |
| Comment tone | Concise | concise, detailed, educational, assertive or chill |
| Path filters | None | Globs for which files get reviewed |

A repository can also carry a `.cavix.yaml` or `.cavix.json` with path filters,
disabled agents, tone, `failOn` severities and pre-merge rules. What it sets
overrides the dashboard for that repository; what it leaves out keeps the
dashboard's value. It is read from the branch being merged **into**, so a pull
request cannot loosen the rules it is judged by.

Owners and admins change settings, keys and repositories. Reviewers accept and
reject findings. Members can look. People join a workspace with an invite link
from the Team page.

## Talking to Cavix on a pull request

Anyone with write access to the repository can mention Cavix in a comment.

| Command | What it does | Costs a model call |
|---|---|:---:|
| `@cavixcode review` | Full review of the current head. Deletes Cavix's earlier inline comments first, dismisses a stale blocking review, and lifts a pause. | yes |
| `@cavixcode summary` | Rewrites just the summary in the description. No findings, no inline comments. | yes, one cheap pass |
| `@cavixcode fix` | Opens one draft pull request against this branch that applies the suggested fixes, saying which were proven. Needs the App's **Contents: Read & write** permission. | no |
| `@cavixcode <question>` | Answers a question about the change, for example `@cavixcode does this handle a webhook retry?` | yes, one cheap pass |
| `@cavixcode resolve` | Dismisses Cavix's blocking review and removes its inline comments. | no |
| `@cavixcode pause` | Stops automatic reviews on this pull request. | no |
| `@cavixcode resume` | Starts them again. | no |
| `@cavixcode configure` | Points at the dashboard. | no |
| `@cavixcode help` | The table above, posted on the PR. | no |

The pause is stored as a hidden marker in Cavix's own comment on the pull
request, not in a database. The orchestrator is a restartable, horizontally
scaled worker, so anything held in its memory is lost on the next deploy and
invisible to its siblings. GitHub is already the shared, durable store both of
them can see.

Cavix adds an eyes reaction to your comment the moment it picks the command up,
so silence always means the webhook never arrived rather than "it is thinking".

One thing GitHub does not allow, so neither can we: a review posted as a plain
comment can be neither dismissed nor deleted through the API, by anyone,
including the account that posted it. `review` and `resolve` therefore clear the
inline comments and dismiss a blocking review, and GitHub collapses the old
review bodies as outdated on its own once the lines move.

---

## Repository layout

```
services/
  edge/            Stage 0. Go webhook receiver, writes to a Redis Stream
  orchestrator/    Stage 1. The durable workflow: diff, model pass, sandbox, post
  control-plane/   The dashboard API and UI: onboarding, settings, past reviews
packages/
  core/            Shared domain types and the unified-diff parser
  gateway/         The BYOK-first model gateway, with token and cost logging
  sandbox/         Stage 2. One sandbox port, three backends
  deterministic/   Stage 3. Secret scanning, SAST, and a 24-linter registry
  policy/          Stage 3c. The optional, off-by-default org policy gate
  analyzer/        Stage 4. Code graph, blast radius, incremental index
  context/         Stage 7. Context assembly, repository rules, cheap-model compression
  agents/          Stage 8. The 7-agent ensemble and signal-based model routing
  critic/          Stage 8b. Deterministic hallucination checks before adjudication
  adjudicator/     Stage 9. Dedupe, vote, threshold, policy immunity
  verifier/        Stage 10. Execution-grounded verification
  orggraph/        Stage 5. Cross-repo impact, contracts to consumer call sites
  telemetry/       Stage 6. CI/CD telemetry and regression prediction
  learning/        Stage 12. The accept and reject calibration loop
  metrics/         Stage 13. A dependency-free Prometheus registry
  governance/      SSO/SAML, SCIM, RBAC, tamper-evident audit log
  zero-retention/  Stage 13. Verified proof that no customer code persists
  license/         Offline Ed25519 signed licences
  legacy/          COBOL, PL/SQL, C, C++, Java, .NET and IaC modernization
  fixpr/           The verified fix-PR agent. Always a draft, never auto-merged
  ide/             Pre-PR local review engine, for editor plugins
  batch/           Modernization at scale, verification-gated per change
  differ/          An exact Myers diff, for the one host that hands over no diff
  lenses/          The review-lens marketplace and per-org confidence models
  analytics/       ROI: action rate, defects caught, reviewer-hours saved
  review-session/  Fresh vs incremental reviews, the PR finding ledger, and the
                   single in-flight review slot per pull request
  repoconfig/      The .cavix.yaml and .cavix.json parser
  pipeline/        Composes stages 3, 3c, 4, 7, 8 and 9 into runPhase1Review
eval/              Gold-labelled PRs, competitor comparison, external benchmarks
deploy/            One-server Compose install, Helm chart with deny-all egress, Terraform, cosign signing
docs/compliance/   Air-gapped data flow, hardening, SOC 2 and ISO 27001 mapping
editors/           The VS Code extension, and a JetBrains descriptor with no code yet
```

---

## Configuration

The orchestrator reads everything from the environment. The ones you are most
likely to touch:

| Variable | Default | Purpose |
|---|---|---|
| `CAVIX_REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection. A single URL, or the discrete `CAVIX_REDIS_HOST` and friends |
| `CAVIX_APP_ID` | none | GitHub App id. Required in production |
| `CAVIX_APP_PRIVATE_KEY_FILE` | none | Path to the App's .pem. Prefer this over the inline variable, since hosting dashboards mangle multi-line values |
| `CAVIX_CONTROL_PLANE_URL` | none | Where to fetch org settings and record reviews. Without it, reviews never reach the dashboard |
| `CAVIX_INTERNAL_TOKEN` | none | Shared secret between the orchestrator and the control plane |
| `CAVIX_LLM_PROVIDER` | `anthropic` | Fallback provider when an org has not chosen one |
| `CAVIX_LLM_MODEL` | `claude-opus-5` | Fallback model. Reviews are the product, so capability wins over cost, and BYOK means the org pays their provider directly |
| `CAVIX_SUMMARY_IN_DESCRIPTION` | on | Set to `off` to keep the summary in the review comment |
| `CAVIX_REVIEW_BADGES` | on | Set to `off` for air-gapped GitHub Enterprise, where the image proxy cannot reach shields.io |
| `CAVIX_DEEP_REVIEW` | on | Set to `off` to review with a single model pass instead of stages 3 to 9. Halves the model spend per review, at 81.8% F1 instead of 95.7% |
| `CAVIX_CROSS_REPO` | on | Set to `off` to stop tracing a changed interface to its consumers in other repositories |
| `CAVIX_CI_TELEMETRY` | on | Set to `off` to stop reading CI history and warning about pipelines that are getting slower |
| `CAVIX_VERIFY` | on | Set to `off` to post findings without reproducing them in a sandbox first |
| `CAVIX_BOT_HANDLE` | `cavixcode` | The handle people type to trigger a command |
| `CAVIX_GITLAB` | on | Set to `off` to stop reviewing GitLab merge requests |
| `CAVIX_GITLAB_URL` | `https://gitlab.com` | Your self-managed GitLab instance |
| `CAVIX_GITLAB_WEBHOOK_SECRET` | none | On the **edge**. The token you set on the GitLab project hook. Without it, GitLab deliveries are rejected |
| `CAVIX_BITBUCKET` | on | Set to `off` to stop reviewing Bitbucket Cloud pull requests |
| `CAVIX_BITBUCKET_WEBHOOK_SECRET` | none | On the **edge**. The secret on your Bitbucket webhook, Cloud or Data Center. Without it, Bitbucket deliveries are rejected |
| `CAVIX_BITBUCKET_SERVER_URL` | none | Your self-hosted Bitbucket Data Center root. Setting it is what turns Data Center on: there is no default host |
| `CAVIX_AZURE` | on | Set to `off` to stop reviewing Azure DevOps pull requests |
| `CAVIX_AZURE_URL` | `https://dev.azure.com` | Your on-premises Azure DevOps Server collection |
| `CAVIX_AZURE_WEBHOOK_SECRET` | none | On the **edge**. The **password** half of the Basic credential on your Azure service hook, because Azure web hooks sign nothing. Without it, Azure deliveries are rejected |
| `CAVIX_REVIEW_CONCURRENCY` | `3` | Pull requests reviewed at once by one orchestrator. Set to 1 on a machine with 1GB of memory or less |
| `CAVIX_SANDBOX_BACKEND` | `docker` | Where reproductions run: `docker` (isolated, no network) or `local` (a child process, for a machine without Docker) |
| `CAVIX_AIRGAPPED` | off | Set to `true` on both Node services to refuse every outbound request except to the model, the dashboard and the code hosts you name. Needs `CAVIX_SELFHOSTED_URL` |
| `CAVIX_SELFHOSTED_URL` | none | Your own OpenAI-compatible model server |
| `CAVIX_EGRESS_ALLOW` | none | Extra hosts an air-gapped install may reach, comma-separated |
| `CAVIX_METRICS` | on | Set to `off` to disable `/metrics` on both services |

See [SETUP_KEYS.md](SETUP_KEYS.md) for how to get each credential, and
[GUIDE.md](GUIDE.md) §8B for the full production install walkthrough.

---

## Bitbucket Cloud

Same workflow, same output, one honest subtraction.

| Where | What |
|---|---|
| Edge | `CAVIX_BITBUCKET_WEBHOOK_SECRET`, and a repository webhook at the same `/webhook` URL with **Pull request: Created** and **Updated** ticked |
| Dashboard | Paste a Bitbucket access token under **Integrations** |

**Cavix does not take chat commands on Bitbucket, and will not.** A command has
to be authorized before it spends your model budget, and Bitbucket's permission
lookup for an arbitrary commenter needs workspace-admin scope a review bot has no
business holding. Automatic reviews on pull request events work fully.

Two other differences, both declared rather than faked: there are no comment
reactions (so no acknowledgment emoji), and no repository tree listing, because
Bitbucket pages `/src` one directory at a time and mapping a repository would
spend your rate limit before a review is posted. Changes-requested IS real here
and reversible, so blocking works as it does on GitHub.

---

## Bitbucket Data Center (self-hosted Bitbucket Server)

A **different product** from Bitbucket Cloud, sharing only the name: a different
REST surface (`/rest/api/1.0/projects/KEY/repos/slug`), different payload shapes,
different comment anchors, and optimistic locking on every write. So it is a
separate client, not a base URL.

| Where | What |
|---|---|
| Edge | `CAVIX_BITBUCKET_WEBHOOK_SECRET`, and a repository webhook at the same `/webhook` URL with **Pull request: Opened**, **Source branch updated** and **Modified** ticked |
| Orchestrator | `CAVIX_BITBUCKET_SERVER_URL` = your instance root. There is no default: every install has its own |
| Dashboard | Paste an HTTP access token with repository **write** under **Integrations** |

It can do one thing Cloud cannot: list a repository tree cheaply, so Stage 5's
cross-repo contract discovery works here. It cannot do one thing Cloud can:
report CI history, because Data Center has no built-in pipeline product and the
build-status API records a state and a URL with **no duration**. Stage 6 measures
a duration trend, so `ciHistory` is false rather than reporting plausible zeros.
Chat commands are refused for the same reason as on Cloud.

---

## Azure DevOps

Same workflow, same output, and the one host where Cavix builds the diff itself.

| Where | What |
|---|---|
| Edge | `CAVIX_AZURE_WEBHOOK_SECRET`, and a **Service Hook** → Web Hooks subscription on **Pull request created** and **Pull request updated**, pointed at the same `/webhook` URL |
| | In that subscription, set **Basic authentication**: any username, and this secret as the password |
| Orchestrator | `CAVIX_AZURE_URL` only for an on-premises server. `https://dev.azure.com` is the default |
| Dashboard | Paste a PAT with **Code (read & write)**, **Pull Request Threads (read & write)** and **Build (read)** under **Integrations** |

**Azure service hooks sign nothing.** HTTP Basic is the only credential they can
carry, so that is what the edge verifies, in constant time, before it parses a
byte of the body. It authenticates the SENDER but not the BODY, which is why it
gets its own secret rather than sharing one with another host.

### The diff, which is the whole difference

Every other host hands over a unified diff. Azure's `diffs/commits` returns a
list of changed **paths** and no content, so Cavix reads both versions of each
changed file and diffs them locally with Myers' algorithm, checked line for line
against `git diff -U3`.

That matters because everything downstream treats the diff as exact: which lines
a comment may anchor to, what line a finding points at, and where the sandbox
reproduces a bug. So when a file **cannot** be diffed exactly, Cavix does not
approximate it. It leaves the file out and says so on the review, under a
**Not Reviewed** section naming the file and the reason:

- over 20,000 lines in one file,
- rewritten past the edit budget (a total rewrite is not a diff anyone reads),
- binary content, detected by its bytes rather than its extension,
- or beyond the 60 files Cavix diffs per pull request.

A review that quietly skipped two files would be claiming coverage it does not
have, which is the same failure as printing a number nothing measured.

### What is different on Azure, and how you are told

| | GitHub | Azure DevOps |
|---|---|---|
| Review object | One atomic review | **Threads.** A summary thread, then one anchored thread per finding |
| Blocking a merge | `Request changes` | **Not possible.** A bot can only vote if it was added as a reviewer, so blocking is a PR **status** a branch policy can require, and the review says so |
| Reactions | Emoji on the comment | None. Azure has a "like" and no vocabulary |
| Chat commands | Yes, authorized at the edge | **Refused.** See below |
| CI history (Stage 6) | Actions runs | Azure Pipelines builds, named, so two pipelines are never averaged together |

**Cavix does not take chat commands on Azure DevOps, and will not.** Deciding
whether some other user may contribute needs the Graph API or a Security-namespace
ACL read, both organisation-level scopes a review bot should not hold. A command
path that cannot check permission is an open door. Automatic reviews on pull
request events work fully.

## Observability

Both services expose Prometheus text at `/metrics`, pull-based and off by nothing
outbound, so it works in an air-gapped cluster. Set `CAVIX_METRICS=off` to
disable.

| Metric | What it answers |
|---|---|
| `cavix_reviews_total{outcome}` | Is Cavix working at all |
| `cavix_review_duration_seconds` | Is it getting slower |
| `cavix_stage_duration_seconds{stage}` | WHICH part got slower |
| `cavix_stage_failures_total{stage}` | **Which stage has been silently degrading** |
| `cavix_queue_depth` | Is it falling behind |
| `cavix_model_cost_usd_total` | Is spend running away |
| `cavix_findings_total{outcome}` | Is verification still suppressing anything |
| `cavix_api_requests_total{class}` | Is the dashboard rejecting what the orchestrator sends |

The fourth row is the one that matters. Every stage in Cavix degrades rather than
failing, on purpose, which means a stage can be broken for a week while every
review still posts and looks fine. That counter is the only place it shows.

**No label carries a repository, organisation, path, branch, commit, finding or
model.** All of those are unbounded (one time series per value, kept for a year)
and three of them are customer data in an endpoint usually less protected than
the database. The per-customer view is the dashboard, which is authenticated and
scoped. Series are capped per metric, so a mistake becomes one visible
`overflow="true"` series rather than an outage in your monitoring.

## Running it yourself

Cavix is built to run on your infrastructure, including with no internet access.

- [deploy/README.md](deploy/README.md) has the Helm chart, which ships with a
  deny-all egress network policy, plus Terraform and cosign image signing.
- [docs/compliance/AIR_GAPPED_DATA_FLOW.md](docs/compliance/AIR_GAPPED_DATA_FLOW.md)
  traces every byte in an air-gapped install and shows how the no-egress claim is
  tested rather than asserted.
- [docs/compliance/SECURITY_HARDENING.md](docs/compliance/SECURITY_HARDENING.md)
  and [docs/compliance/SOC2_ISO27001_READINESS.md](docs/compliance/SOC2_ISO27001_READINESS.md)
  cover the control mapping for a security review.

Run `npm run airgap-demo` to watch it prove no egress, validate an offline
licence and verify that nothing was retained.

### Zero retention, per review

Every review that verifies a finding provisions a sandbox and destroys it. Cavix
then checks that the destruction actually happened and records what it found, on
the review, where you can retrieve it later:

```
Zero retention   proven · 3 sandboxes
3 of 3 sandboxes verified destroyed after this review. No customer code remains.
  purged · docker · the container is absent from the Docker daemon, and its
                    workspace was a tmpfs that cannot outlive it
```

`GET /api/reviews/:id/retention` returns the same artefact months later, which is
what a security review actually asks for.

Read the verdict carefully, because it is deliberately not always "proven":

| Verdict | Means |
|---|---|
| proven | Every sandbox was checked and every check passed |
| partial | Some sandboxes were checked; the rest ran on a backend this deployment cannot inspect after teardown |
| unverified | No sandbox was provisioned, or no check could run |
| violated | A check found something still there. Recorded, logged, and not hidden |

A backend Cavix cannot inspect after teardown reports `unverifiable` rather than
clean. "We could not check" and "we checked and it was gone" are different
claims, and a proof that merges them is a slogan. The record itself carries
counts, backend names and a verdict, and no path, file name, commit or code: a
retention proof that retained a workspace path would be the problem it claims to
have solved.

---

## Further reading

- [ARCHITECTURE.md](ARCHITECTURE.md) for why each seam is where it is
- [GUIDE.md](GUIDE.md) for the operator's walkthrough, from zero to a live install
- [CHANGELOG.md](CHANGELOG.md) for what shipped when
- [SETUP_KEYS.md](SETUP_KEYS.md) for the credentials you need and where to get them
