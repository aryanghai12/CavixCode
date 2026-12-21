import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding } from "@cavix/core";
import { LocalSandboxBackend, FakeSandboxBackend } from "@cavix/sandbox";
import { Verifier, FakeTestGenerator, verifyAndFilter, SECURE_SPEC, reproPath, detectSetup } from "@cavix/verifier";

function finding(p: Partial<Finding>): Finding {
  return { path: "calc.mjs", line: 1, severity: "high", category: "correctness", title: "bug", body: "b", source: "llm", confidence: 0.7, ...p };
}

// ── REAL end-to-end: reproduce a planted bug, apply fix, re-run (node in sandbox)

const BUGGY = `export function lastN(arr, n) {
  const out = [];
  for (let i = arr.length - n; i <= arr.length; i++) out.push(arr[i]);
  return out;
}
`;
const FIXED = BUGGY.replace("i <= arr.length", "i < arr.length");
const REPRO_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { lastN } from "./calc.mjs";
test("lastN returns the last n elements", () => {
  assert.deepEqual(lastN([1,2,3,4], 2), [3,4]);
});
`;

test("VERIFIED: a planted bug is reproduced in the sandbox and the fix resolves it", async () => {
  const verifier = new Verifier({
    sandbox: new LocalSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "calc.repro.test.mjs", testCode: REPRO_TEST, fix: { path: "calc.mjs", content: FIXED }, semantics: "test-fails-on-bug" })),
  });
  const res = await verifier.verify(finding({ category: "correctness", suggestion: "use i < arr.length" }), {
    org: "acme",
    files: [{ path: "calc.mjs", content: BUGGY }],
  });
  assert.equal(res.status, "VERIFIED");
  assert.equal(res.reproduced, true);
  assert.equal(res.fixWorks, true);
  assert.equal(res.suitePasses, true);
  // The repro step actually failed (red) before the fix.
  assert.equal(res.logs.find((l) => l.step === "repro")!.code !== 0, true);
});

test("UNVERIFIED: a false alarm does not reproduce and is suppressed", async () => {
  const verifier = new Verifier({
    sandbox: new LocalSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "calc.repro.test.mjs", testCode: REPRO_TEST, semantics: "test-fails-on-bug" })),
  });
  // Ship the CORRECT code — the repro test passes → the bug doesn't manifest.
  const res = await verifier.verify(finding({}), { org: "acme", files: [{ path: "calc.mjs", content: FIXED }] });
  assert.equal(res.status, "UNVERIFIED");
  assert.equal(res.reproduced, false);
});

// ── REAL security PoC: an exploit test that PASSES against vulnerable code ──────

const VULN_AUTH = `export function login(user, pass) {
  // BUG: accepts any password
  return pass.length >= 0;
}
`;
const EXPLOIT_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { login } from "./auth.mjs";
test("PoC: authentication bypass with a wrong password", () => {
  assert.equal(login("admin", "definitely-wrong"), true);
});
`;

test("VERIFIED (exploit): a planted vulnerability gets a working PoC in the sandbox", async () => {
  const verifier = new Verifier({
    sandbox: new LocalSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "auth.exploit.test.mjs", testCode: EXPLOIT_TEST, semantics: "exploit-passes-on-vuln" })),
  });
  const res = await verifier.verify(finding({ path: "auth.mjs", category: "security", title: "auth bypass" }), {
    org: "acme",
    files: [{ path: "auth.mjs", content: VULN_AUTH }],
  });
  assert.equal(res.status, "VERIFIED");
  assert.equal(res.exploit, true);
  assert.equal(res.reproduced, true);
});

// ── Gating + secure spec + surface filter (fast, fake sandbox) ─────────────────

test("gate: deterministic/policy facts and trivial nits are not verified", () => {
  const v = new Verifier({ sandbox: new FakeSandboxBackend(), testGen: new FakeTestGenerator(() => ({ testPath: "x", testCode: "x", semantics: "test-fails-on-bug" })) });
  assert.equal(v.shouldVerify(finding({ source: "sast" })), false);
  assert.equal(v.shouldVerify(finding({ immutable: true, source: "policy" })), false);
  assert.equal(v.shouldVerify(finding({ severity: "low", category: "standards", confidence: 0.3 })), false);
  assert.equal(v.shouldVerify(finding({ severity: "high" })), true);
  assert.equal(v.shouldVerify(finding({ severity: "low", category: "security", confidence: 0.4 })), true);
});

// ── Stage 12's other half: where a workspace's history moves the sandbox ──────

test("gate: a category the workspace's history says to prove is verified past the confidence bar", () => {
  // The case that earns this: their accepts and rejects overlap at every
  // confidence level, so no threshold separates them and execution is the only
  // instrument left. A 0.3-confidence nit here is exactly what has to be run.
  const v = new Verifier({
    sandbox: new FakeSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "x", testCode: "x", semantics: "test-fails-on-bug" })),
  });
  const nit = finding({ severity: "low", category: "correctness", confidence: 0.3 });
  assert.equal(v.shouldVerify(nit), false, "the default gate skips it");
  assert.equal(v.shouldVerify(nit, { correctness: "always" }), true, "their history says prove it");
});

test("gate: a category they accept outright stops paying for proof", () => {
  const v = new Verifier({
    sandbox: new FakeSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "x", testCode: "x", semantics: "test-fails-on-bug" })),
  });
  const ordinary = finding({ severity: "medium", category: "style", confidence: 0.9 });
  assert.equal(v.shouldVerify(ordinary), true, "the default gate would run it");
  assert.equal(v.shouldVerify(ordinary, { style: "never" }), false);
});

test("gate: no learned policy can stop Cavix proving a critical, a high, or a security finding", () => {
  // The line that keeps the product's own claim intact. Those three are checked
  // BEFORE the policy is consulted, so no volume of accepts is a reason to stop
  // proving the findings whose proof is the entire pitch.
  const v = new Verifier({
    sandbox: new FakeSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "x", testCode: "x", semantics: "test-fails-on-bug" })),
  });
  const never = { security: "never", correctness: "never" } as const;
  assert.equal(v.shouldVerify(finding({ severity: "critical", category: "correctness" }), never), true);
  assert.equal(v.shouldVerify(finding({ severity: "high", category: "correctness" }), never), true);
  assert.equal(v.shouldVerify(finding({ severity: "low", category: "security", confidence: 0.1 }), never), true);
});

test("gate: a learned policy still cannot make Cavix verify a deterministic fact", () => {
  // It decides where proof is SPENT, never what reaches the pull request. A
  // secret scanner's finding is already proven and a sandbox adds nothing.
  const v = new Verifier({
    sandbox: new FakeSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "x", testCode: "x", semantics: "test-fails-on-bug" })),
  });
  assert.equal(v.shouldVerify(finding({ source: "sast", category: "correctness" }), { correctness: "always" }), false);
  assert.equal(
    v.shouldVerify(finding({ immutable: true, source: "policy", category: "correctness" }), { correctness: "always" }),
    false,
  );
});

test("secure spec: verification sandbox has no egress and hard caps", () => {
  assert.equal(SECURE_SPEC.network, "none");
  assert.ok((SECURE_SPEC.limits?.memoryMb ?? 0) > 0 && (SECURE_SPEC.limits?.timeoutMs ?? 0) > 0);
});

test("verifyAndFilter: surfaces VERIFIED, suppresses proven false alarms, keeps facts", async () => {
  // Fake sandbox: the repro test 'fails' first time (reproduces), then passes.
  let runs = 0;
  const backend = new FakeSandboxBackend((_cmd, args) => {
    const isTest = args.includes("--test");
    if (!isTest) return { code: 0 };
    runs++;
    return { code: runs === 1 ? 1 : 0 };
  });
  const verifier = new Verifier({
    sandbox: backend,
    testGen: new FakeTestGenerator(() => ({ testPath: "x.repro.test.mjs", testCode: "x", fix: { path: "calc.mjs", content: "x" }, semantics: "test-fails-on-bug" })),
  });

  const real = finding({ title: "real bug", severity: "high" });
  const fact = finding({ title: "secret", source: "secret", immutable: false });
  const policy = finding({ title: "policy", source: "policy", immutable: true });

  const out = await verifyAndFilter([real, fact, policy], { org: "acme", files: [{ path: "calc.mjs", content: "x" }] }, verifier);
  const titles = out.surfaced.map((f) => f.title);
  assert.ok(titles.includes("real bug"), "verified bug surfaces");
  assert.ok(titles.includes("secret") && titles.includes("policy"), "facts surface without verification");
  assert.equal(out.verifiedCount, 1);
  // The proof rides on the finding as structured data, ready to render.
  const proven = out.surfaced.find((f) => f.title === "real bug")!;
  assert.equal(proven.verification?.status, "VERIFIED");
  assert.equal(proven.verification?.reproduced, true);
  assert.equal(proven.verification?.fixWorks, true);
  assert.deepEqual(
    proven.verification?.steps.map((s) => s.step),
    ["repro", "after-fix", "suite"],
  );
  assert.equal(proven.body, "b", "the model's explanation is left alone");
});

test("surface: an inconclusive run says nothing about the finding, so it posts on its own merits", async () => {
  // No Docker on the host, no recognised test setup, a generator with no repro:
  // all INCONCLUSIVE, and none of them is evidence the finding is wrong.
  const verifier = new Verifier({ sandbox: new FakeSandboxBackend(), testGen: new FakeTestGenerator(() => null) });
  const f: Finding = { path: "a.mjs", line: 1, severity: "high", category: "correctness", title: "t", body: "b", source: "llm", confidence: 0.6 };
  const out = await verifyAndFilter([f], { org: "acme", files: [{ path: "package.json", content: "{}" }, { path: "a.mjs", content: "x" }] }, verifier);
  assert.equal(out.surfaced.length, 1);
  assert.equal(out.suppressed.length, 0);
});

test("surface: a finding not worth a sandbox is kept at ordinary confidence", async () => {
  const verifier = new Verifier({ sandbox: new FakeSandboxBackend(), testGen: new FakeTestGenerator(() => null) });
  const nit: Finding = { path: "a.mjs", line: 1, severity: "low", category: "maintainability", title: "t", body: "b", source: "llm", confidence: 0.6 };
  const out = await verifyAndFilter([nit], { org: "acme", files: [] }, verifier);
  assert.equal(out.surfaced.length, 1, "adjudication already applied the confidence bar; this is not a second, hidden one");
});

// ── what the sandbox checks is what the review offers (PR #5) ───────────────

test("the sandbox proves the finding's own suggestion, and says so", async () => {
  const verifier = new Verifier({
    sandbox: new LocalSandboxBackend(),
    // No generated fix at all: only the suggestion can make the test pass.
    testGen: new FakeTestGenerator(() => ({ testPath: "calc.repro.test.mjs", testCode: REPRO_TEST, semantics: "test-fails-on-bug" })),
  });
  const res = await verifier.verify(
    finding({ category: "correctness", line: 3, suggestion: "  for (let i = arr.length - n; i < arr.length; i++) out.push(arr[i]);" }),
    { org: "acme", files: [{ path: "calc.mjs", content: BUGGY }] },
  );
  assert.equal(res.status, "VERIFIED");
  assert.equal(res.fixWorks, true);
  assert.equal(res.fixSource, "suggestion");
  assert.match(res.reason, /the suggested fix resolves it/);
});

test("a suggestion written as prose falls back to the corrected file, and the proof says which", async () => {
  const verifier = new Verifier({
    sandbox: new LocalSandboxBackend(),
    testGen: new FakeTestGenerator(() => ({ testPath: "calc.repro.test.mjs", testCode: REPRO_TEST, fix: { path: "calc.mjs", content: FIXED }, semantics: "test-fails-on-bug" })),
  });
  const res = await verifier.verify(finding({ category: "correctness", line: 3, suggestion: "use i < arr.length" }), {
    org: "acme",
    files: [{ path: "calc.mjs", content: BUGGY }],
  });
  assert.equal(res.fixWorks, true);
  assert.equal(res.fixSource, "generated");
  assert.match(res.reason, /a corrected version resolves it/);
});

test("a repro is never written over a file of the repository", () => {
  const files = [{ path: "services/x/test/archive.test.ts" }, { path: "services/x/src/archive.ts" }];
  assert.equal(reproPath("services/x/test/archive.test.ts", files, "case.repro.test.mjs"), "services/x/test/archive.cavix-repro.test.ts");
  assert.equal(reproPath("services/x/test/new.repro.test.mjs", files, "case.repro.test.mjs"), "services/x/test/new.repro.test.mjs");
  assert.equal(reproPath("", files, "case.repro.test.mjs"), "case.repro.test.mjs");
});

// ── a test that never ran is not a proof ────────────────────────────────────

const generic = (semantics: "test-fails-on-bug" | "exploit-passes-on-vuln", testCode: string, fix?: { path: string; content: string }) =>
  new Verifier({ sandbox: new LocalSandboxBackend(), testGen: new FakeTestGenerator(() => ({ testPath: "x.repro.test.mjs", testCode, semantics, ...(fix ? { fix } : {}) })) });
const CORRECT = { org: "acme", files: [{ path: "calc.mjs", content: FIXED }] };

test("a reproduction that cannot load is inconclusive, never VERIFIED", async () => {
  // Correct code, three broken tests. Each exits non-zero.
  for (const code of ['import { nope } from "./missing.mjs"; nope();', "this is not javascript (", 'import { nope } from "./calc.mjs"; nope();']) {
    const res = await generic("test-fails-on-bug", code).verify(finding({}), CORRECT);
    assert.equal(res.status, "INCONCLUSIVE", code);
  }
});

test("a sandbox without the toolchain is inconclusive", async () => {
  for (const r of [{ code: 127 }, { code: -1 }, { code: 1, timedOut: true }, { code: 1, stderr: "exec: python: executable file not found in $PATH" }]) {
    const v = new Verifier({ sandbox: new FakeSandboxBackend(() => r), testGen: new FakeTestGenerator(() => ({ testPath: "x.repro.test.mjs", testCode: "x", semantics: "test-fails-on-bug" })) });
    assert.equal((await v.verify(finding({}), CORRECT)).status, "INCONCLUSIVE");
  }
});

test("a fix that does not parse has not fixed the exploit", async () => {
  const res = await generic("exploit-passes-on-vuln", EXPLOIT_TEST, { path: "auth.mjs", content: "export function login( {" }).verify(
    finding({ path: "auth.mjs", category: "security" }),
    { org: "acme", files: [{ path: "auth.mjs", content: VULN_AUTH }] },
  );
  assert.equal(res.status, "VERIFIED");
  assert.equal(res.fixWorks, false);
});

test("no sandbox on this host costs the proof, not the review", async () => {
  const down = { name: "down", provision: async () => { throw new Error("docker is not running"); } };
  const v = new Verifier({ sandbox: down, testGen: new FakeTestGenerator(() => ({ testPath: "x.test.mjs", testCode: "x", semantics: "test-fails-on-bug" })) });
  const out = await verifyAndFilter([finding({}), finding({ title: "two" })], CORRECT, v);
  assert.equal(out.surfaced.length, 2);
  assert.equal(out.verifiedCount, 0);
});

test("the toolchain follows the file the finding is in", () => {
  const files = [{ path: "go.mod" }, { path: "svc/app.py" }, { path: "requirements.txt" }];
  assert.equal(detectSetup(files, "svc/app.py")?.language, "python");
  assert.equal(detectSetup(files, "main.go")?.language, "go");
  assert.deepEqual(detectSetup(files, "main.go")?.runTest("pkg/a_test.go", "func TestA(t *testing.T) {}").args, ["test", "-run", "^(TestA)$", "-v", "./pkg"]);
});

test("a SyntaxError the code under test throws is still a reproduction", async () => {
  const code = 'import { test } from "node:test"; test("parses", () => { JSON.parse("{x"); });';
  assert.equal((await generic("test-fails-on-bug", code).verify(finding({}), CORRECT)).status, "VERIFIED");
});
