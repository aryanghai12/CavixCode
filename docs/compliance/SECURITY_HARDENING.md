# Security hardening

Cavix runs untrusted code and handles private source, so isolation and least
privilege are designed in, not bolted on.

## Runtime / pod hardening (Helm defaults)
- `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`
- `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`
- `automountServiceAccountToken: false` (no ambient kube API access)
- Writable scratch is an in-memory `emptyDir` (`medium: Memory`), wiped on exit
- Namespace label `pod-security.kubernetes.io/enforce: restricted`

## Sandbox (Stage 2/10) — untrusted code execution
- Kubernetes: the orchestrator pod, which runs the reproductions, is itself under the
  `gvisor` RuntimeClass (kernel isolation)
- Docker backend: `--network none`, all capabilities dropped, no-new-privileges, CPU, memory
  and pids caps, read-only rootfs + tmpfs `/work`
- `local` backend: a child process with a scrubbed environment and no secrets. It has the
  isolation of the machine it runs on and nothing more, so use it for code you trust
- Hard wall-clock cap; ephemeral, destroyed after every job (`packages/sandbox`, `packages/zero-retention`)

## Network
- Default-deny ingress + egress NetworkPolicies; only DNS + in-cluster services
  permitted; no `0.0.0.0/0` (see AIR_GAPPED_DATA_FLOW.md)
- Application-layer egress guard as a second barrier, on in both Node services whenever
  `CAVIX_AIRGAPPED=true`

## Dashboard
- Every request reads the person's workspace and role from the store, so a removed or
  demoted user loses access on their next click
- Joining a workspace takes an invite link; switching on a GitHub repository takes proof from
  GitHub that the person can already reach it
- Passwords hashed with scrypt; sign-in attempts throttled; signed, HttpOnly, SameSite cookies
- Content-Security-Policy with no inline script, no framing, and `nosniff` on every response
- Known gap: email addresses are not verified for password accounts, and there is no
  password reset. Prefer GitHub sign-in

## Secrets
- BYOK keys, webhook secrets, and tokens are never logged — only non-reversible
  fingerprints (`gateway keyFingerprint`, `edge obs.Fingerprint`)
- Webhook authenticity: constant-time HMAC-SHA256, fail-closed
- Image signatures verified with a public key only on the cluster

## Supply chain
- cosign-signed images; offline keypair verification at admission
- Zero/minimal third-party deps (stdlib-first Go edge; fetch-based providers)
- CI gates: vet/lint, typecheck, tests, eval F1 regression gate

## Data handling
- Zero-retention mode: verified purge of all customer code post-review;
  metadata-only persistence
- Deterministic findings (secrets/SAST/policy/telemetry) cannot be dropped by an
  LLM; policy findings are immutable
