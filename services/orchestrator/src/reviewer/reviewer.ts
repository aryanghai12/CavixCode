import type { Gateway } from "@cavix/gateway";
import { numberLines, renderDiffForModel, SEVERITY_RANK, type Finding, type ReviewResult, type Severity } from "@cavix/core";
import {
  ASK_SYSTEM_PROMPT,
  JUDGE_SYSTEM_PROMPT,
  RESOLUTION_SYSTEM_PROMPT,
  REVIEW_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildAskMessage,
  buildJudgeMessage,
  buildResolutionMessage,
  buildUserMessage,
  toneRule,
  type JudgeCandidate,
  type ResolutionCandidate,
} from "./prompt.ts";
import { parseJudgeReply, parseModelReview, parseResolutionReply } from "./parse.ts";

// The Reviewer owns every model call that shapes what a human reads: the
// primary review, the description, the grounding judge, the re-review
// resolution check, and answers to questions. It is provider-agnostic and
// BYOK-safe: it only knows the org id and asks the gateway to resolve the rest.

export interface ReviewInput {
  org: string;
  title: string;
  diff: string;
  /** Optional model override (e.g. cheaper model for small diffs). */
  model?: string;
  /** How the org asked Cavix to write, chosen on the dashboard. */
  tone?: string;
  /** The author's PR description, with Cavix's own block removed. */
  description?: string;
  /** Changed files at head, already line-numbered and bounded. */
  files?: string;
  /** Still-open earlier findings, one per line, so they are not re-raised. */
  priorFindings?: string;
  /** The team's own written rules that cover the changed files. */
  rules?: string;
}

export interface AskInput {
  org: string;
  title: string;
  diff: string;
  /** The question a human typed after "@cavixcode". */
  question: string;
  model?: string;
  tone?: string;
}

export interface AskResult {
  answer: string;
  costUsd: number;
  model: string;
}

export interface JudgeInput {
  org: string;
  title: string;
  diff: string;
  findings: Finding[];
  /** Head content of a file, or null when it cannot be read. */
  fileContent: (path: string) => string | null;
  model?: string;
  /** The same rules the reviewers were given. */
  rules?: string;
}

export interface JudgeOutcome {
  /** What survived, with confidence, severity and line corrected by the judge. */
  findings: Finding[];
  /** What the judge refuted against the code, with its reason. */
  rejected: Array<{ finding: Finding; reason: string }>;
  /**
   * What the judge could neither confirm nor refute, and Cavix therefore does
   * not post. A reviewer that "proves its findings before it speaks" does not
   * speak on a maybe. The one exception, high-severity security, stays in
   * `findings` with its severity capped, because a missed vulnerability costs
   * more than a comment somebody closes.
   */
  unconfirmed: Array<{ finding: Finding; reason: string }>;
  /** False when the judge could not run; `findings` is then the input unchanged. */
  judged: boolean;
  costUsd: number;
}

export interface ResolutionInput {
  org: string;
  entries: Array<{ fingerprint: string; path: string; line: number; title: string; body?: string }>;
  fileContent: (path: string) => string | null;
  /** What the latest push changed, raw unified diff. */
  deltaDiff: string;
  model?: string;
}

export interface ReviewerOptions {
  gateway: Gateway;
  maxTokens?: number;
}

/** How many candidate findings one judge call may weigh. */
const JUDGE_BATCH = 15;
/** Lines of head code shown either side of a finding. */
const WINDOW_RADIUS = 30;

export class Reviewer {
  private readonly gateway: Gateway;
  private readonly maxTokens: number;

  constructor(opts: ReviewerOptions) {
    this.gateway = opts.gateway;
    // A thorough review of a mid-sized pull request is several thousand output
    // tokens of JSON. 4096 truncated it, and a truncated reply parses as
    // nothing, which looked exactly like a clean review. 8192 is the largest
    // budget every supported model accepts; asking for more is a hard 400 on
    // models whose output limit is 8192.
    this.maxTokens = opts.maxTokens ?? 8192;
  }

  /** The primary review: findings plus the full description of the change. */
  async review(input: ReviewInput): Promise<ReviewResult> {
    const { response, cost } = await this.gateway.complete(input.org, {
      system: REVIEW_SYSTEM_PROMPT + toneRule(input.tone),
      messages: [
        {
          role: "user",
          content: buildUserMessage({
            title: input.title,
            diff: renderDiffForModel(input.diff),
            ...(input.description ? { description: input.description } : {}),
            ...(input.files ? { files: input.files } : {}),
            ...(input.priorFindings ? { priorFindings: input.priorFindings } : {}),
            ...(input.rules ? { rules: input.rules } : {}),
          }),
        },
      ],
      model: input.model,
      maxTokens: this.maxTokens,
      temperature: 0,
    });

    const parsed = parseModelReview(response.text);
    return {
      summary: parsed.summary,
      // Attributed, so adjudication can tell this pass's findings apart from a
      // specialist's: two findings from one reviewer are two findings.
      findings: parsed.findings.map((f) => ({ ...f, agent: f.agent ?? "primary" })),
      walkthrough: parsed.walkthrough,
      effort: parsed.effort,
      ...(parsed.effortMinutes !== undefined ? { effortMinutes: parsed.effortMinutes } : {}),
      ...(parsed.releaseNotes.length > 0 ? { releaseNotes: parsed.releaseNotes } : {}),
      ...(parsed.changes.length > 0 ? { changes: parsed.changes } : {}),
      ...(parsed.checks.length > 0 ? { checks: parsed.checks } : {}),
      ...(parsed.diagram ? { diagram: parsed.diagram } : {}),
      usage: response.usage,
      costUsd: cost.costUsd,
      model: response.model,
    };
  }

  /**
   * The prose half of a review: summary, release notes, change table and
   * effort, no findings. Used by "@cavixcode summary".
   */
  async summarise(input: ReviewInput): Promise<ReviewResult> {
    const { response, cost } = await this.gateway.complete(input.org, {
      system: SUMMARY_SYSTEM_PROMPT + toneRule(input.tone),
      messages: [
        {
          role: "user",
          content: buildUserMessage({
            title: input.title,
            diff: renderDiffForModel(input.diff),
            ...(input.description ? { description: input.description } : {}),
          }),
        },
      ],
      model: input.model,
      maxTokens: Math.min(this.maxTokens, 6000),
      temperature: 0,
    });
    const parsed = parseModelReview(response.text);
    return {
      summary: parsed.summary,
      // Belt and braces: the prompt forbids findings, but a model that returns
      // them anyway must not have them reach a pull request unadjudicated.
      findings: [],
      walkthrough: parsed.walkthrough,
      effort: parsed.effort,
      ...(parsed.effortMinutes !== undefined ? { effortMinutes: parsed.effortMinutes } : {}),
      ...(parsed.releaseNotes.length > 0 ? { releaseNotes: parsed.releaseNotes } : {}),
      ...(parsed.changes.length > 0 ? { changes: parsed.changes } : {}),
      ...(parsed.checks.length > 0 ? { checks: parsed.checks } : {}),
      ...(parsed.diagram ? { diagram: parsed.diagram } : {}),
      usage: response.usage,
      costUsd: cost.costUsd,
      model: response.model,
    };
  }

  /**
   * The grounding judge: try to refute every candidate against the real code.
   *
   * Fails soft. A judge that cannot run returns the findings unchanged with
   * `judged: false`, because losing the review over the second opinion would
   * be the worse trade.
   */
  async judge(input: JudgeInput): Promise<JudgeOutcome> {
    const pass: Finding[] = [];
    const candidates: Finding[] = [];
    for (const f of input.findings) {
      // Org policy findings are the owner's own rules, compiled to checks. They
      // are facts by construction and not the judge's to overrule.
      // Cross-repo impact is read off the contract graph, not inferred.
      if (f.immutable || f.source === "policy" || f.source === "telemetry" || f.agent === "cross-repo") pass.push(f);
      else candidates.push(f);
    }
    if (candidates.length === 0) return { findings: input.findings, rejected: [], unconfirmed: [], judged: true, costUsd: 0 };

    const numberedDiff = renderDiffForModel(input.diff, 60_000);
    const batches: Finding[][] = [];
    for (let i = 0; i < candidates.length; i += JUDGE_BATCH) batches.push(candidates.slice(i, i + JUDGE_BATCH));

    let costUsd = 0;
    const kept: Finding[] = [];
    const rejected: Array<{ finding: Finding; reason: string }> = [];
    const unconfirmed: Array<{ finding: Finding; reason: string }> = [];
    let anyJudged = false;

    const results = await Promise.all(
      batches.map(async (batch) => {
        const cands: JudgeCandidate[] = batch.map((f, i) => ({
          id: i + 1,
          path: f.path,
          line: f.line,
          ...(f.endLine ? { endLine: f.endLine } : {}),
          severity: f.severity,
          category: f.category,
          title: f.title,
          body: f.body,
          window: windowFor(input.fileContent(f.path), f),
        }));
        try {
          const { response, cost } = await this.gateway.complete(input.org, {
            system: JUDGE_SYSTEM_PROMPT,
            messages: [{ role: "user", content: buildJudgeMessage(input.title, numberedDiff, cands, input.rules) }],
            ...(input.model ? { model: input.model } : {}),
            maxTokens: 4000,
            temperature: 0,
          });
          return { batch, verdicts: parseJudgeReply(response.text), cost: cost.costUsd, ok: true };
        } catch {
          return { batch, verdicts: [], cost: 0, ok: false };
        }
      }),
    );

    for (const r of results) {
      costUsd += r.cost;
      if (!r.ok) {
        kept.push(...r.batch);
        continue;
      }
      anyJudged = true;
      const byId = new Map(r.verdicts.map((v) => [v.id, v]));
      r.batch.forEach((f, i) => {
        const v = byId.get(i + 1);
        if (!v) {
          kept.push(f);
          return;
        }
        if (v.verdict === "rejected") {
          rejected.push({ finding: f, reason: v.reason || "refuted against the code" });
          return;
        }
        let severity: Severity = f.severity;
        // The judge may lower a severity, never raise one: inflation is the
        // failure it is here to correct, not to introduce.
        if (v.severity && SEVERITY_RANK[v.severity] < SEVERITY_RANK[f.severity]) severity = v.severity;
        let line = f.line;
        let endLine = f.endLine;
        if (v.line && Math.abs(v.line - f.line) <= 15 && v.line !== f.line) {
          const span = f.endLine && f.endLine > f.line ? f.endLine - f.line : 0;
          line = v.line;
          endLine = span > 0 ? v.line + span : undefined;
        }
        if (v.verdict === "confirmed") {
          kept.push({ ...f, severity, line, ...(endLine ? { endLine } : { endLine: undefined }), confidence: Math.min(0.97, Math.max(f.confidence, 0.85)) });
        } else if (f.category === "security" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high) {
          // Plausible but unproven, and the one kind worth surfacing anyway. It
          // must not pose as a blocking defect.
          const capped: Severity = SEVERITY_RANK[severity] > SEVERITY_RANK.medium ? "medium" : severity;
          kept.push({ ...f, severity: capped, line, ...(endLine ? { endLine } : { endLine: undefined }), confidence: Math.min(f.confidence, 0.6) });
        } else {
          unconfirmed.push({ finding: f, reason: v.reason || "the code shown does not confirm it" });
        }
      });
    }

    return { findings: [...pass, ...kept], rejected, unconfirmed, judged: anyJudged, costUsd };
  }

  /**
   * Re-review: for each earlier finding in code the push changed, is it fixed?
   * Returns fingerprint -> verdict. Entries the model did not answer for are
   * absent, which the ledger treats as "decide by the old rule".
   */
  async checkResolved(
    input: ResolutionInput,
  ): Promise<{ verdicts: Map<string, { status: "fixed" | "open"; line?: number; reason: string }>; costUsd: number }> {
    const verdicts = new Map<string, { status: "fixed" | "open"; line?: number; reason: string }>();
    if (input.entries.length === 0) return { verdicts, costUsd: 0 };
    const entries = input.entries.slice(0, 30);
    const cands: ResolutionCandidate[] = entries.map((e, i) => ({
      id: i + 1,
      path: e.path,
      line: e.line,
      title: e.title,
      body: e.body ?? "",
      window: windowFor(input.fileContent(e.path), { line: e.line }, 45),
    }));
    const { response, cost } = await this.gateway.complete(input.org, {
      system: RESOLUTION_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildResolutionMessage(cands, renderDiffForModel(input.deltaDiff, 40_000)) }],
      ...(input.model ? { model: input.model } : {}),
      maxTokens: 3000,
      temperature: 0,
    });
    for (const r of parseResolutionReply(response.text)) {
      const e = entries[r.id - 1];
      if (!e) continue;
      verdicts.set(e.fingerprint, { status: r.status, ...(r.line ? { line: r.line } : {}), reason: r.reason });
    }
    return { verdicts, costUsd: cost.costUsd };
  }

  /**
   * Answer a question someone typed on the pull request ("@cavixcode does this
   * handle a retry?"). Prose, never findings.
   */
  async ask(input: AskInput): Promise<AskResult> {
    const { response, cost } = await this.gateway.complete(input.org, {
      system: ASK_SYSTEM_PROMPT + toneRule(input.tone),
      messages: [
        // Numbered and bounded like a review's, so an answer can cite a line and a
        // huge pull request does not make the question unanswerable.
        { role: "user", content: buildAskMessage({ title: input.title, diff: renderDiffForModel(input.diff), question: input.question }) },
      ],
      model: input.model,
      maxTokens: Math.min(this.maxTokens, 4096),
      temperature: 0,
    });
    return { answer: response.text.trim(), costUsd: cost.costUsd, model: response.model };
  }
}

/** Line-numbered head code around a finding, or "" when the file is unreadable. */
function windowFor(content: string | null, f: { line: number; endLine?: number }, radius = WINDOW_RADIUS): string {
  if (content === null || content === "") return "";
  const end = f.endLine && f.endLine > f.line ? f.endLine : f.line;
  const center = Math.round((f.line + end) / 2);
  return numberLines(content, { center, radius: radius + Math.ceil((end - f.line) / 2) });
}
