import type { Finding } from "@cavix/core";
import type { ExecResult, Sandbox, SandboxBackend, SandboxSpec } from "@cavix/sandbox";
import { detectSetup } from "./setup.ts";
import type { TestGenerator } from "./testgen.ts";
import {
  type StepLog,
  type VerificationResult,
  type VerifyContext,
} from "./types.ts";

export interface VerifierOptions {
  sandbox: SandboxBackend;
  testGen: TestGenerator;
  /** Sandbox hardening — no egress + caps. Defaults are secure. */
  sandboxSpec?: SandboxSpec;
  /** Only verify findings at/above this confidence (unless high severity). */
  confidenceGate?: number;
}

// The secure default spec: NO network, hard caps, ephemeral. Verification runs
// untrusted repo code + model-written tests, so isolation is non-negotiable.
export const SECURE_SPEC: SandboxSpec = {
  network: "none",
  limits: { cpus: 1, memoryMb: 1024, timeoutMs: 30_000 },
  label: "cavix-verify",
};

export class Verifier {
  private readonly sandbox: SandboxBackend;
  private readonly testGen: TestGenerator;
  private readonly spec: SandboxSpec;
  private readonly gate: number;

  constructor(opts: VerifierOptions) {
    this.sandbox = opts.sandbox;
    this.testGen = opts.testGen;
    this.spec = opts.sandboxSpec ?? SECURE_SPEC;
    this.gate = opts.confidenceGate ?? 0.5;
  }

  /**
   * Is this finding worth a sandbox?
   *
   * Deterministic facts (secret/sast/linter) and immutable policy findings are
   * already proven, so they never pay sandbox cost. Of the rest, anything
   * high-impact or confident is verified and trivial nits are not.
   *
   * `policy` is Stage 12's other half: what this WORKSPACE'S own accept and
   * reject history says about spending proof in this category. It is a
   * parameter rather than a field for the same reason the retention hook is on
   * the context: a Verifier is built once at boot and shared by every review
   * this orchestrator runs concurrently, so one held here would apply one
   * customer's learned policy to another customer's pull request.
   *
   * Two things it may NOT do, and both are the point:
   *   - it cannot skip critical, high or security. Those are checked before it
   *     is consulted, because their proof is the product's own claim and no
   *     volume of accepts is a reason to stop making it.
   *   - it cannot suppress anything. It decides where proof is SPENT, never
   *     what reaches the pull request; that is Stage 9's job and its invariants
   *     are untouched.
   */
  shouldVerify(f: Finding, policy?: Record<string, "always" | "never">): boolean {
    if (f.immutable) return false;
    if (f.source !== "llm") return false;
    if (f.severity === "critical" || f.severity === "high") return true;
    if (f.category === "security") return true;
    const learned = policy?.[f.category];
    // "always": this team's accepts and rejects overlap at every confidence
    // level, so a threshold cannot separate them and execution is the only
    // instrument left. Prove even the ones the gate would skip.
    if (learned === "always") return true;
    // "never": they accept essentially all of this category, so a proof changes
    // no decision they were going to make.
    if (learned === "never") return false;
    return f.confidence >= this.gate;
  }

  async verify(finding: Finding, ctx: VerifyContext): Promise<VerificationResult> {
    const setup = detectSetup(ctx.files, finding.path);
    const exploit = finding.category === "security";
    const logs: StepLog[] = [];
    if (!setup) {
      return inconclusive(exploit, "no recognized build/test setup", logs, 0);
    }

    // Write the test BEFORE paying for a sandbox. A generator that has no
    // repro for this finding (or returns garbage) used to cost a full
    // provision, a copy of every file and a teardown, to learn nothing.
    let generated;
    let costUsd = 0;
    try {
      const out = await this.testGen.generate(finding, ctx, setup);
      generated = out.generated;
      costUsd = out.costUsd;
    } catch (err) {
      return inconclusive(exploit, `could not write a reproduction: ${(err as Error).message}`, logs, 0);
    }
    if (!generated || !generated.testCode.trim()) return inconclusive(exploit, "no test generated", logs, costUsd);
    generated = { ...generated, testPath: reproPath(generated.testPath, ctx.files, setup.testPathFor("case")) };
    // The fix the sandbox checks is the one the review will OFFER: the finding's
    // own suggestion applied to its lines. The generator's full-file rewrite is
    // the fallback when there is no suggestion. Checking the generator's fix and
    // then posting a different suggestion under "suggested fix resolves it"
    // claimed a proof for code that never ran.
    const suggested = applySuggestion(finding, ctx.files);

    let sbx: Sandbox;
    try {
      sbx = await this.sandbox.provision({ ...(setup.image ? { image: setup.image } : {}), ...this.spec });
    } catch (err) {
      // No sandbox is a fact about this host, not about the finding, and it must
      // not take the other findings of the review down with it.
      return inconclusive(exploit, `sandbox unavailable: ${(err as Error).message}`, logs, costUsd);
    }
    try {
      for (const f of ctx.files) await sbx.writeFile(f.path, f.content);
      await sbx.writeFile(generated.testPath, generated.testCode);

      if (setup.install) {
        const r = await sbx.exec(setup.install.cmd, setup.install.args);
        logs.push(step("install", setup.install, r));
      }

      // Pre-fix reproduction.
      const tcmd = setup.runTest(generated.testPath, generated.testCode);
      const r1 = await sbx.exec(tcmd.cmd, tcmd.args);
      logs.push(step("repro", tcmd, r1));
      // A non-zero exit is only a reproduction if the test RAN and failed. A
      // missing interpreter, an import that does not resolve and a syntax error
      // in the generated test all exit non-zero as well, and every one of them
      // used to be published as "Cavix ran the code and watched it happen".
      const broken = didNotRun(r1);
      if (broken) return inconclusive(exploit, `the reproduction could not run: ${broken}`, logs, costUsd);
      const reproduced =
        generated.semantics === "test-fails-on-bug" ? r1.code !== 0 : r1.code === 0;

      if (!reproduced) {
        const reason = exploit
          ? "exploit did not succeed against the code — likely a false alarm"
          : "reproduction test passed against current code — the bug does not manifest";
        return { status: "UNVERIFIED", reproduced: false, exploit, logs, reason, costUsd, testPath: generated.testPath, testCode: generated.testCode };
      }

      // Reproduced. Optionally apply the fix and re-run, then the suite.
      let fixWorks: boolean | undefined;
      let suitePasses: boolean | undefined;
      let fixSource: "suggestion" | "generated" | undefined;
      let applied: { path: string; content: string } | undefined;
      // The posted suggestion first, the generator's rewrite second. A
      // suggestion a model wrote as prose ("use i < arr.length") does not
      // parse as code, and must not cost the finding the fix that does work.
      const candidates: Array<{ source: "suggestion" | "generated"; fix: { path: string; content: string } }> = [
        ...(suggested ? [{ source: "suggestion" as const, fix: suggested }] : []),
        ...(generated.fix ? [{ source: "generated" as const, fix: generated.fix }] : []),
      ];
      if (candidates.length > 0) {
        let last: { r: Awaited<ReturnType<typeof sbx.exec>> } | undefined;
        for (const c of candidates) {
          const original = ctx.files.find((f) => f.path === c.fix.path);
          await sbx.writeFile(c.fix.path, c.fix.content);
          const r2 = await sbx.exec(tcmd.cmd, tcmd.args);
          last = { r: r2 };
          // For an exploit "works" means the exploit now FAILS, and a fix that
          // does not even parse makes everything fail. That is not a fix.
          const works = !didNotRun(r2) && (generated.semantics === "test-fails-on-bug" ? r2.code === 0 : r2.code !== 0);
          if (works) {
            fixWorks = true;
            fixSource = c.source;
            applied = c.fix;
            break;
          }
          // Put the file back before the next candidate, so it is judged on
          // its own and not on top of a rewrite that already failed.
          if (original) await sbx.writeFile(original.path, original.content);
          else await sbx.removeFile(c.fix.path);
        }
        logs.push(step("after-fix", tcmd, last!.r));
        if (fixWorks !== true) fixWorks = false;
        if (applied) await sbx.writeFile(applied.path, applied.content);

        // Take the generated test back out before running the repo's own suite.
        // Otherwise the suite is judged on a test Cavix wrote — and for an
        // exploit PoC that test is SUPPOSED to fail now that the fix is in, so
        // every security verification would report "the suite broke".
        await sbx.removeFile(generated.testPath);
        const scmd = setup.runSuite();
        const r3 = await sbx.exec(scmd.cmd, scmd.args);
        logs.push(step("suite", scmd, r3));
        suitePasses = r3.code === 0;
      }

      const fixed = fixSource === "suggestion" ? "the suggested fix resolves it" : "a corrected version resolves it";
      const reason = exploit
        ? "PoC exploit demonstrated the vulnerability in the sandbox" + (fixWorks ? `; ${fixed}` : "")
        : "bug reproduced by a failing test in the sandbox" + (fixWorks ? `; ${fixed}` : "");
      return {
        status: "VERIFIED",
        reproduced: true,
        fixWorks,
        suitePasses,
        exploit,
        logs,
        reason,
        costUsd,
        testPath: generated.testPath,
        testCode: generated.testCode,
        ...(applied ? { appliedFix: [applied], fixSource } : {}),
      };
    } catch (err) {
      return inconclusive(exploit, `sandbox error: ${(err as Error).message}`, logs, costUsd);
    } finally {
      // Ephemeral, no residual code. A teardown that throws must not replace the
      // result being returned; the check below is what records that it failed.
      await sbx.destroy().catch(() => undefined);
      // ...and then prove it. The hook comes from the per-review CONTEXT, never
      // from this object: a Verifier is built once at boot and shared by every
      // review running concurrently, so a hook held here would file one
      // customer's sandboxes under another customer's retention proof.
      //
      // Swallowed: a cleanup check that throws must not turn a finding Cavix
      // just proved into one it loses.
      if (ctx.onTeardown) {
        try {
          await ctx.onTeardown(sbx);
        } catch {
          /* the attestation loses one entry; the review loses nothing */
        }
      }
    }
  }
}

/**
 * Why this run says nothing about the code, or "" when the test really ran.
 *
 * Reads the runner's own words, and only the ones that mean "could not load". A
 * SyntaxError thrown INSIDE a test (JSON.parse on bad input) is a real failure;
 * the one the module loader prints before any test starts is not, and the loader
 * frame underneath it is what tells them apart.
 */
function didNotRun(r: ExecResult): string {
  if (r.timedOut) return "it hit the time limit";
  const out = `${r.stdout}\n${r.stderr}`;
  if (r.code === -1 || r.code === 126 || r.code === 127) return "the test runner is not available in this sandbox";
  if (/executable file not found|No module named ['"]?pytest/i.test(out)) return "the test runner is not available in this sandbox";
  if (/ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_DIR_IMPORT/.test(out)) return "an import did not resolve";
  if (/^SyntaxError\b[\s\S]{0,300}?(?:compileSourceTextModule|module_job|wrapSafe)|ERR_(?:INVALID|UNSUPPORTED)_TYPESCRIPT_SYNTAX/m.test(out)) return "the code did not load";
  if (/\[(?:build|setup) failed\]|no required module provides package|cannot find package/.test(out)) return "it did not compile";
  if (/ModuleNotFoundError|ImportError while importing|ERROR collecting|collected 0 items|no tests ran/.test(out)) return "the test could not be collected";
  if (/no tests to run|no test files|^(?:#|ℹ) tests 0$/m.test(out)) return "no test was executed";
  return "";
}

/**
 * Where the reproduction is written: the generator's path, unless it would
 * overwrite a file of the repository.
 *
 * A generator once named its repro after the pull request's own test file, so
 * the sandbox overwrote the real tests with Cavix's, and the "suite" step then
 * deleted them. The directory is kept, because the test's relative imports were
 * written from there.
 */
export function reproPath(wanted: string, files: ReadonlyArray<{ path: string }>, fallback: string): string {
  const clean = wanted.replace(/^\.?\/+/, "");
  const taken = new Set(files.map((f) => f.path));
  const base = clean !== "" ? clean : fallback;
  if (!taken.has(base)) return base;
  const slash = base.lastIndexOf("/");
  const dir = slash === -1 ? "" : base.slice(0, slash + 1);
  const name = base.slice(slash + 1);
  const ext = /\.(?:m|c)?[jt]s$|\.py$|\.go$/.exec(name)?.[0] ?? fallback.slice(fallback.lastIndexOf("."));
  const stem = name.slice(0, name.length - ext.length).replace(/\.(?:test|spec)$/, "").replace(/_test$/, "");
  const suffix = ext === ".go" ? "_cavix_repro_test.go" : ext === ".py" ? "_cavix_repro.py" : `.cavix-repro.test${ext}`;
  let candidate = `${dir}${ext === ".py" ? "test_" : ""}${stem}${suffix}`;
  for (let i = 2; taken.has(candidate); i++) candidate = `${dir}${ext === ".py" ? "test_" : ""}${stem}${i}${suffix}`;
  return candidate;
}

/**
 * The file as it would read with the finding's suggestion applied, or null
 * when there is no suggestion or its lines are not in the file.
 */
export function applySuggestion(
  finding: Finding,
  files: ReadonlyArray<{ path: string; content: string }>,
): { path: string; content: string } | null {
  const suggestion = finding.suggestion?.replace(/\n+$/, "");
  if (suggestion === undefined || suggestion.trim() === "") return null;
  const file = files.find((f) => f.path === finding.path);
  if (!file) return null;
  const lines = file.content.split("\n");
  const end = finding.endLine !== undefined && finding.endLine > finding.line ? finding.endLine : finding.line;
  if (finding.line < 1 || end > lines.length) return null;
  lines.splice(finding.line - 1, end - finding.line + 1, ...suggestion.split("\n"));
  return { path: file.path, content: lines.join("\n") };
}

function step(name: string, c: { cmd: string; args: string[] }, r: { code: number; stdout: string; stderr: string; timedOut: boolean }): StepLog {
  // Record the interpreter by name, not by the absolute path this machine
  // happens to have it at ("C:\Program Files\nodejs\node.exe"). The log is shown
  // to humans as evidence, and the path is noise that crowds out the command.
  return { step: name, cmd: `${binName(c.cmd)} ${c.args.join(" ")}`.trim(), code: r.code, timedOut: r.timedOut, output: (r.stdout + r.stderr).slice(0, 2000) };
}

function binName(cmd: string): string {
  const base = cmd.split(/[\\/]/).pop() ?? cmd;
  return base.replace(/\.exe$/i, "");
}

function inconclusive(exploit: boolean, reason: string, logs: StepLog[], costUsd: number): VerificationResult {
  return { status: "INCONCLUSIVE", reproduced: false, exploit, logs, reason, costUsd };
}
