import type { Finding } from "@cavix/core";

// Stage 8 — the multi-agent ensemble. Each agent is a focused reviewer with one
// mission, a default model tier, and the discipline to ABSTAIN when unsure (so
// the ensemble's recall comes from breadth, not from each agent guessing).

export type ModelTier = "cheap" | "frontier";

export interface AgentSpec {
  id: string;
  /** Default finding category for this agent. */
  category: string;
  tier: ModelTier;
  /** What this agent hunts for — becomes the core of its system prompt. */
  mission: string;
}

export interface AgentInput {
  org: string;
  title: string;
  diff: string;
  /** Assembled Stage 7 context (cross-file snippets, discussions). */
  contextPrompt: string;
  /**
   * The full head content of the changed files, line-numbered, when the caller
   * has it. A diff hunk shows three lines of context; deciding whether a null
   * check is missing needs the function, and deciding whether it is handled
   * elsewhere needs the file. Optional, and bounded by the caller.
   */
  filesPrompt?: string;
}

export interface AgentOutput {
  agentId: string;
  abstained: boolean;
  /**
   * The call failed (provider error, unknown model, timeout). NOT the same as
   * abstaining: an abstention is a judgment about the code, a failure is no
   * judgment at all, and counting one as the other is how a review whose every
   * agent 404'd was reported as clean.
   */
  failed?: boolean;
  /** The failure, when `failed`. Provider message, trimmed. */
  error?: string;
  findings: Finding[];
  model: string;
  tier: ModelTier;
  costUsd: number;
}

export interface EnsembleResult {
  findings: Finding[];
  perAgent: AgentOutput[];
  totalCostUsd: number;
  abstainedAgents: string[];
  /** Agents whose call failed outright. See AgentOutput.failed. */
  failedAgents: string[];
}

export interface ModelRouter {
  /** Resolve the concrete model id for an agent given its tier. */
  modelFor(spec: AgentSpec): string;
}
