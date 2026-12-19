import type { Finding } from "@cavix/core";
import type { Verifier } from "./verifier.ts";
import type { VerificationResult, VerifyContext } from "./types.ts";

// Decide what reaches the PR.
//
// Verification ADDS proof; it is a poor tool for taking findings away, and the
// old policy used it as one. Three ways real findings were being deleted:
//
//   1. A finding the gate chose not to verify (a medium correctness bug at 0.7)
//      was dropped unless its confidence was 0.8 or more. Adjudication had
//      already applied the confidence bar; this applied a second, stricter one
//      that nobody could see, and it removed most medium findings.
//   2. INCONCLUSIVE (no recognised test setup, sandbox unavailable, the
//      generator returned nothing) was treated like a weak "no". It is not an
//      answer about the finding at all, only about the infrastructure, and on a
//      host without Docker every verification ends there.
//   3. UNVERIFIED means a model-written test did not reproduce the bug. That is
//      evidence, but weak: the test may not reach the code, may assert the
//      wrong thing, or may need state the sandbox lacks. So it suppresses a
//      finding only when the finding was not independently strong.
//
// Facts (deterministic tools, policy) bypass all of this and always surface.

export interface SurfaceOptions {
  /** Confidence at/above which an unverified or inconclusive finding still posts. */
  highConfidence?: number;
  /** Minimum confidence for a finding that was not sandboxed. Default 0.5. */
  floor?: number;
}

export interface VerifyAndFilterResult {
  surfaced: Finding[];
  suppressed: Array<{ finding: Finding; reason: string }>;
  results: Map<Finding, VerificationResult>;
  verifiedCount: number;
  costUsd: number;
}

export async function verifyAndFilter(
  findings: Finding[],
  ctx: VerifyContext,
  verifier: Verifier,
  opts: SurfaceOptions = {},
): Promise<VerifyAndFilterResult> {
  const highConf = opts.highConfidence ?? 0.85;
  const floor = opts.floor ?? 0.5;
  const surfaced: Finding[] = [];
  const suppressed: Array<{ finding: Finding; reason: string }> = [];
  const results = new Map<Finding, VerificationResult>();
  let verifiedCount = 0;
  let costUsd = 0;

  for (const f of findings) {
    if (f.immutable || f.source !== "llm") {
      surfaced.push(f);
      continue;
    }
    if (!verifier.shouldVerify(f, ctx.verifyByCategory)) {
      if (f.confidence >= floor) surfaced.push(f);
      else suppressed.push({ finding: f, reason: "low confidence and not worth a sandbox run" });
      continue;
    }

    const result = await verifier.verify(f, ctx);
    results.set(f, result);
    costUsd += result.costUsd;

    if (result.status === "VERIFIED") {
      verifiedCount++;
      surfaced.push(annotate(f, result));
    } else if (result.status === "UNVERIFIED") {
      if (f.confidence >= highConf) surfaced.push(f);
      else suppressed.push({ finding: f, reason: `verification: ${result.reason}` });
    } else {
      // INCONCLUSIVE says nothing about the finding. Keep it on its own merits.
      if (f.confidence >= floor) surfaced.push(f);
      else suppressed.push({ finding: f, reason: `low confidence (${result.reason})` });
    }
  }

  return { surfaced, suppressed, results, verifiedCount, costUsd };
}

/**
 * Stamp the proof onto a verified finding.
 *
 * Structured, not prose: the badge and the step log are rendered by whoever
 * shows the finding (PR comment, dashboard, IDE), so the receipt survives in a
 * form they can each present properly instead of being glued into the body as
 * markdown that only GitHub understands.
 */
function annotate(f: Finding, r: VerificationResult): Finding {
  return {
    ...f,
    // It ran. It happened. Confidence is no longer an estimate.
    confidence: Math.max(f.confidence, 0.99),
    verification: {
      status: r.status,
      exploit: r.exploit,
      reproduced: r.reproduced,
      fixWorks: r.fixWorks,
      suitePasses: r.suitePasses,
      ...(r.fixSource ? { fixSource: r.fixSource } : {}),
      reason: r.reason,
      testPath: r.testPath,
      steps: r.logs.map((l) => ({ step: l.step, cmd: l.cmd, code: l.code, timedOut: l.timedOut })),
    },
  };
}
