# Air-gapped data flow — and proof nothing leaves the cluster

This document describes how Cavix processes code with **zero outbound network
calls**, and how to independently verify it.

## The data flow (air-gapped mode)

```
        ┌────────────────────────── customer Kubernetes namespace "cavix" ──────────────────────────┐
        │                                                                                            │
 PR ───▶ edge (webhook) ──XADD──▶ Redis ──▶ orchestrator ──▶ sandbox (gVisor, no egress)            │
 (in-cluster                                  │  clone PR commit (in-cluster SCM only)               │
  SCM/mirror)                                 │  Stage 3/4/5/6 analysis (in-process)                 │
        ▲                                     │  Stage 7 context ──▶ gateway ──▶ cavix-model (vLLM)  │
        │                                     │  Stage 8 agents  ──▶ gateway ──▶ cavix-model         │
        │                                     │  Stage 10 verify  (sandbox, no egress)               │
        └──────── post review ◀───────────────┘  Stage 13 teardown + zero-retention purge           │
        (in-cluster SCM API)                                                                         │
        └────────────────────────────────────────────────────────────────────────────────────────────┘
                       ⛔  no arrow crosses the namespace boundary to the internet
```

Every box is a pod in the `cavix` namespace, except your code host. The only LLM is `cavix-model`
(a self-hosted open model with an OpenAI-compatible API). Changed files are read from
your code host, analyzed, sent **only** to the in-cluster model, run in an ephemeral
sandbox, and purged. The SCM is the customer's own server (GitHub Enterprise, GitLab,
Bitbucket Data Center or Azure DevOps Server). If it runs outside the cluster, its address
is named in `scm.egressCidrs` and becomes the one permitted exit, from the orchestrator pod
only. The chart refuses a `/0` there.

## Two independent layers enforce "no egress"

1. **Kernel / CNI — NetworkPolicy** (`cavix-default-deny-egress`): `egress: []`
   for every Cavix pod. A second policy permits only DNS + in-cluster services
   (model, Postgres, Redis, peers). **No rule references `0.0.0.0/0`.** A packet
   to the internet is dropped by the CNI before it leaves the node.

2. **Application — the egress guard**: with `CAVIX_AIRGAPPED=true` (which the chart sets)
   both Node services replace the global `fetch` as they start. It reaches the model, the
   dashboard, and the code hosts named in the configuration, plus loopback and `*.svc`. Any
   other host throws `EgressBlockedError`, on every redirect hop too. The list is printed in
   the log at startup. (Proven in `packages/gateway/test/airgap.test.ts`.)

Defense in depth: layer 1 stops the packet; layer 2 stops the call from ever being made,
and says so in a log you can read. Layer 2 covers this application's own requests. A
dependency that opened a raw socket would go around it, which is why layer 1 is not optional.

## Prove it

```bash
# 1. The policy denies egress and names no external CIDR.
kubectl -n cavix get networkpolicy cavix-default-deny-egress -o yaml
#    spec.egress: []

# 2. From inside a Cavix pod, the internet is unreachable.
kubectl -n cavix exec deploy/cavix-orchestrator -- \
  sh -c 'wget -T3 -qO- https://api.anthropic.com || echo BLOCKED'
#    → BLOCKED

# 3. The in-cluster model IS reachable (inference works).
kubectl -n cavix exec deploy/cavix-orchestrator -- \
  sh -c 'wget -T3 -qO- http://cavix-model.cavix.svc.cluster.local:8000/health'
#    → ok

# 4. The application guard refuses cloud hosts even if the policy were absent.
node --test "packages/gateway/test/*.test.ts"   # airgap.test.ts: cloud hosts throw, model reached
```

## Licensing & updates (no phone-home)

There is no activation call and no telemetry. A license can be issued as an **offline
Ed25519-signed** file and verified with pure crypto (`@cavix/license`); the running services
do not require one. Image signatures (cosign keypair) are verified offline at admission. Model
weights and image updates arrive via the customer's registry mirror.

## What is persisted

In zero-retention mode (default for regulated installs) **no customer code
persists** after a review: the sandbox is destroyed and the purge is verified
(`@cavix/zero-retention`). Only metadata — finding counts, rule ids, file paths,
line numbers, severities — may be stored; code bodies, suggestions, and evidence
snippets are stripped (`metadataOnly`).
