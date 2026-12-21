import { addedLines, numberLines, renderDiffForModel, type Finding } from "@cavix/core";
import type { CodeIndex, Embedder } from "@cavix/analyzer";
import { runDeterministic } from "@cavix/deterministic";
import { PolicyEngine, type OrgPolicyConfig } from "@cavix/policy";
import {
  collectRules,
  ContextAssembler,
  MapFileReader,
  renderContextPrompt,
  type Compressor,
  type PastDiscussions,
  type ReviewContext,
} from "@cavix/context";
import { AGENTS, AgentEnsemble, type ModelRouter, type ModelTierConfig } from "@cavix/agents";
import { adjudicate } from "@cavix/adjudicator";
import { screen } from "@cavix/critic";
import type { Gateway } from "@cavix/gateway";

// The Phase 1 review pipeline: deterministic + policy (Stage 3/3c) ∥ context
// (Stage 4/7) → ensemble (Stage 8) → adjudication (Stage 9). It is the
// context-aware successor to the Phase 0 single pass. Stage 2 (sandbox) hosts the
// clone and any external tools; Stage 10 (verification) will slot between the
// ensemble and adjudication once the verifier lands.

export interface SourceFile {
  path: string;
  content: string;
}

export interface Phase1Deps {
  gateway: Gateway;
  /** Whole-repo index (built at onboarding / incrementally on push). */
  index: CodeIndex;
  /** Repo snapshot for deterministic scanning, policy, and context reads. */
  sourceFiles: SourceFile[];
  /** Rule and convention files (CLAUDE.md, .cavix/rules/*), read for rules only. */
  ruleFiles?: SourceFile[];
  policyEngine?: PolicyEngine;
  discussions?: PastDiscussions;
  embedder?: Embedder;
  compressor?: Compressor;
  router?: ModelRouter;
  tierConfig?: ModelTierConfig;
  confidenceThreshold?: number;
  /**
   * Stage 12's learned per-category bars for this workspace. Absent categories
   * fall back to `confidenceThreshold`. See the adjudicator for why only moved
   * categories appear.
   */
  thresholdByCategory?: Record<string, number>;
  budgetTokens?: number;
  /** Specialists the repository switched off, by id ("standards"). */
  disabledAgents?: readonly string[];
  /** Bound on the full-file context handed to agents. Default 60k chars. */
  filesBudgetChars?: number;
}

export interface Phase1Input {
  org: string;
  title: string;
  diff: string;
  /** Org policy gate config — defaults to OFF if omitted. */
  policyConfig?: OrgPolicyConfig;
}

export interface Phase1Result {
  findings: Finding[];
  context: ReviewContext;
  deterministicCount: number;
  /**
   * Scanners that actually executed, by name. Distinct from
   * `deterministicCount`, which counts findings: a clean repo runs every tool and
   * reports nothing, and a caller that wants to say "24 tools ran" must not read
   * that number off the findings.
   */
  toolsRun: string[];
  toolsSkipped: string[];
  policyCount: number;
  /** Specialists that were asked. */
  ensembleSize: number;
  ensembleAbstained: string[];
  /** Agents whose model call failed outright, with the first error seen. */
  ensembleFailed: string[];
  ensembleError?: string;
  /**
   * Tool findings dropped because they sit on lines this pull request did not
   * add. A secret scanner reading the whole file reports a placeholder on line
   * 118 of a file whose diff touched line 140; that is not this change's
   * finding, and posting it as one is the false positive people remember.
   */
  outOfDiffDropped: number;
  /** Repository rules that matched the changed paths and were put in front of the model. */
  rulesApplied: number;
  /**
   * Findings the critic could not support against the material the reviewer was
   * shown: a phantom file, a line past the end of one, a symbol that exists
   * nowhere. Dropped before clustering, so agreement could not rescue them.
   */
  unsupportedCount: number;
  droppedCount: number;
  clusters: number;
  immutableKept: number;
  totalCostUsd: number;
}

export async function runPhase1Review(input: Phase1Input, deps: Phase1Deps): Promise<Phase1Result> {
  const reader = new MapFileReader(Object.fromEntries(deps.sourceFiles.map((f) => [f.path, f.content])));

  // Stage 3 + 3c (deterministic) and Stage 4/7 (context) run in parallel.
  const policyEngine = deps.policyEngine ?? new PolicyEngine();
  const assembler = new ContextAssembler({
    index: deps.index,
    files: reader,
    discussions: deps.discussions,
    compressor: deps.compressor,
    embedder: deps.embedder,
    budgetTokens: deps.budgetTokens,
  });

  // The team's own rules. Whoever built `sourceFiles` decides whether the rule
  // files are among them; `ruleFiles` is for a caller that read them separately,
  // because on most pull requests they are not files the change touched.
  //
  // Cavix knew a great deal about the CODE and nothing about the TEAM. It could
  // see that a handler builds a SQL string; it could not know this repository
  // decided that handlers never touch SQL, wrote it down, and has been enforcing
  // it by hand in every review since.
  const rules = collectRules([...(deps.ruleFiles ?? []), ...deps.sourceFiles]);

  const [rawDeterministic, context] = await Promise.all([
    runDeterministic({ files: deps.sourceFiles }),
    // The agents are shown the numbered diff separately, so the context budget
    // is spent on what the diff does NOT say.
    assembler.assemble({ org: input.org, diff: input.diff, rules, includeDiff: false }),
  ]);

  // Tools read whole files. Only what this change WROTE is this change's
  // finding: everything else was there before the pull request and will be
  // there after it, and reporting it here is noise at best and, for a secret
  // scanner matching a demo placeholder, an alarming false positive.
  const added = addedLines(input.diff);
  const deterministicFindings = rawDeterministic.findings.filter((f) => added.get(f.path)?.has(f.line) === true);
  const outOfDiffDropped = rawDeterministic.findings.length - deterministicFindings.length;
  const deterministic = { ...rawDeterministic, findings: deterministicFindings };

  // Stage 3c policy gate (OFF by default → []).
  const policyFindings = policyEngine.evaluate(
    { files: deps.sourceFiles, index: deps.index },
    input.policyConfig ?? { enabled: false, rules: {} },
  );

  const contextPrompt = renderContextPrompt(context);
  const filesPrompt = renderFilesForModel(deps.sourceFiles, input.diff, deps.filesBudgetChars);

  // Stage 8 ensemble, grounded with the assembled cross-file context.
  const ensemble = new AgentEnsemble({
    gateway: deps.gateway,
    router: deps.router,
    tierConfig: deps.tierConfig,
    agents: AGENTS.filter((a) => !(deps.disabledAgents ?? []).includes(a.id)),
  });
  const ensembleResult = await ensemble.run({
    org: input.org,
    title: input.title,
    // Line-numbered, so a model copies a line number instead of computing it.
    diff: renderDiffForModel(input.diff),
    contextPrompt,
    filesPrompt,
  });

  // Every agent failed: the model is unreachable, the id is wrong for this
  // provider, the key is bad. That is not a clean review, and returning one
  // here is exactly how the deep path used to post "no issues" on every pull
  // request for workspaces whose provider rejected the routed model. Throw, so
  // the caller falls back or reports the failure where a human can see it.
  if (ensembleResult.failedAgents.length > 0 && ensembleResult.failedAgents.length === ensembleResult.perAgent.length) {
    const first = ensembleResult.perAgent.find((a) => a.error)?.error ?? "unknown error";
    throw new Error(`every review agent failed: ${first}`);
  }

  // Stage 8b — the critic's deterministic screen, before adjudication.
  //
  // It reads each draft finding against the material the reviewer was actually
  // shown and answers one question: does that material support this claim? No
  // model is called, so it runs on every finding of every review at no cost and
  // with no variance.
  //
  // It has to run BEFORE clustering. Adjudication treats independent agreement
  // as confirmation and raises confidence for it, and for models of one family
  // reading one context that independence is largely fictional: they agree on
  // the same hallucination and the bonus pushes it past the threshold. Agreement
  // is evidence about the models, not about the code.
  const all = [...deterministic.findings, ...ensembleResult.findings, ...policyFindings];
  const reports = screen(all, {
    diff: input.diff,
    knownSymbols: deps.index.allSymbolNames?.() ?? [],
    // Everything the reviewers were shown, whole files included. Leaving those
    // out marked a finding down for naming a variable it could plainly see.
    contextText: `${contextPrompt}\n${filesPrompt}`,
    // The real length of every file that was read, so a line past the end of one
    // is caught here instead of being posted.
    fileLines: new Map(deps.sourceFiles.map((f) => [f.path, f.content.split("\n").length])),
  });
  //
  // Two outcomes, and they are not the same thing. UNSUPPORTED is a fact about
  // the claim (no such file, no such line) and the finding is dropped.
  // REPAIRABLE means the claim may well be true and the corpus simply does not
  // carry it, so it is trusted LESS and still posted. Deleting somebody's bug
  // report on a partial corpus would be worse than the hallucination this is
  // trying to catch.
  const objections = new Map<Finding, string>();
  const screened = all.map((f, i) => {
    const r = reports[i];
    if (!r) return f;
    const exempt = f.source !== "llm" || f.immutable === true;
    if (r.verdict === "UNSUPPORTED" && !exempt) {
      objections.set(f, r.objection);
      return f;
    }
    if (r.confidenceFactor < 1 && !exempt) {
      return { ...f, confidence: Math.round(f.confidence * r.confidenceFactor * 100) / 100 };
    }
    return f;
  });

  const adjudicated = adjudicate(screened, {
    confidenceThreshold: deps.confidenceThreshold,
    thresholdByCategory: deps.thresholdByCategory,
    unsupported: (f) => {
      const reason = objections.get(f);
      return reason ? `critic: ${reason}` : undefined;
    },
  });

  return {
    findings: adjudicated.findings,
    unsupportedCount: objections.size,
    context,
    deterministicCount: deterministic.findings.length,
    toolsRun: deterministic.toolsRun,
    toolsSkipped: deterministic.toolsSkipped,
    policyCount: policyFindings.length,
    ensembleSize: ensembleResult.perAgent.length,
    ensembleAbstained: ensembleResult.abstainedAgents,
    ensembleFailed: ensembleResult.failedAgents,
    ...(ensembleResult.failedAgents.length > 0
      ? { ensembleError: ensembleResult.perAgent.find((a) => a.error)?.error ?? "" }
      : {}),
    outOfDiffDropped,
    rulesApplied: context.items.filter((i) => i.kind === "rule").length,
    droppedCount: adjudicated.dropped.length,
    clusters: adjudicated.clusters,
    immutableKept: adjudicated.immutableKept,
    totalCostUsd: ensembleResult.totalCostUsd,
  };
}

/**
 * The changed files as the agents should read them: whole, line-numbered, and
 * bounded. Files are ordered by how much of them the diff touches, so on a wide
 * pull request the budget goes to the files with the most changed code.
 */
export function renderFilesForModel(
  files: readonly SourceFile[],
  diff: string,
  budgetChars = 60_000,
): string {
  if (files.length === 0) return "";
  const added = addedLines(diff);
  const ordered = [...files].sort((a, b) => (added.get(b.path)?.size ?? 0) - (added.get(a.path)?.size ?? 0));
  const out: string[] = [];
  let used = 0;
  for (const f of ordered) {
    if (!added.has(f.path)) continue;
    const lines = f.content.split("\n").length;
    let body: string;
    if (f.content.length <= 24_000) {
      body = numberLines(f.content);
    } else {
      // Too large to send whole: send windows around what changed.
      const changed = [...(added.get(f.path) ?? [])].sort((a, b) => a - b);
      const windows: string[] = [];
      let lastEnd = 0;
      for (const ln of changed) {
        if (ln <= lastEnd) continue;
        windows.push(numberLines(f.content, { center: ln, radius: 40 }));
        lastEnd = ln + 40;
        if (windows.join("\n").length > 20_000) break;
      }
      if (windows.length === 0) continue; // only deletions: nothing to show
      body = windows.join("\n...\n");
    }
    const block = `### ${f.path} (${lines} lines)\n${body}`;
    if (used + block.length > budgetChars) {
      out.push(`### ${f.path} (omitted for length)`);
      continue;
    }
    out.push(block);
    used += block.length;
  }
  return out.join("\n\n");
}
