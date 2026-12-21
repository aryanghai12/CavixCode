import type { LLMUsage } from "./provider.ts";

// Cost accounting (Stage 13) starts here. Prices are USD per 1,000,000 tokens.
//
// IMPORTANT: these are *configurable defaults*, not ground truth. List prices
// change and BYOK customers may have negotiated rates, so operators override
// this table via gateway config. Logic never bakes in a number — it always
// reads from a ModelPrice map. Unknown models cost 0 here but still log token
// counts, so spend is never silently fabricated.
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}

export const DEFAULT_PRICING: Record<string, ModelPrice> = {
  // Claude family (default routing: Opus reason / Sonnet build / Haiku compress).
  "claude-fable-5-2": { inputPerMTok: 8, outputPerMTok: 40 },
  "claude-fable-5-1": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-fable-5": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
  "claude-opus-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-8": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-7": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-6": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-sonnet-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-sonnet-4-6": { inputPerMTok: 3, outputPerMTok: 15 },
  // Prompts up to 100K tokens; the provider bills longer ones at a higher rate.
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5 },
  // Google Gemini.
  "gemini-2.5-pro": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gemini-2.5-flash": { inputPerMTok: 0.3, outputPerMTok: 2.5 },
  "gemini-2.0-flash": { inputPerMTok: 0.1, outputPerMTok: 0.4 },
  // OpenAI.
  "gpt-5": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gpt-5-mini": { inputPerMTok: 0.25, outputPerMTok: 2 },
  "gpt-4.1": { inputPerMTok: 2, outputPerMTok: 8 },
  "gpt-4o": { inputPerMTok: 2.5, outputPerMTok: 10 },
  "o4-mini": { inputPerMTok: 1.1, outputPerMTok: 4.4 },
  // Deterministic test provider — free.
  "fake-model": { inputPerMTok: 0, outputPerMTok: 0 },
};

/**
 * The price row for a model id, tolerating the snapshot suffix providers add.
 *
 * Ask OpenAI for `gpt-4o` and the response says `gpt-4o-2024-08-06`; Anthropic
 * answers an alias with `...-20251001`. An exact lookup missed both, so real
 * spend was recorded as zero for whole providers.
 */
export function priceFor(
  model: string,
  pricing: Record<string, ModelPrice> = DEFAULT_PRICING,
): ModelPrice | undefined {
  const own = (id: string) => (Object.hasOwn(pricing, id) ? pricing[id] : undefined);
  return own(model) ?? own(model.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/, ""));
}

/** computeCostUsd converts a usage record into dollars under a pricing table. */
export function computeCostUsd(
  model: string,
  usage: LLMUsage,
  pricing: Record<string, ModelPrice> = DEFAULT_PRICING,
): number {
  const p = priceFor(model, pricing);
  if (!p) return 0;
  const cost =
    (usage.inputTokens / 1_000_000) * p.inputPerMTok +
    (usage.outputTokens / 1_000_000) * p.outputPerMTok;
  // Round to 6 decimals (sub-cent precision) to keep ledgers tidy.
  return Math.round(cost * 1e6) / 1e6;
}
