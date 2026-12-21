// What each model family accepts, kept in one place because getting it wrong is
// a hard 400 on every single review rather than a slightly worse answer.
//
// Two facts vary by family and both have broken the product before:
//
//   SAMPLING. Current Claude models (Opus 4.7 onwards, and everything in the 5
//   family) reject `temperature` outright, as do OpenAI's GPT-5 and o-series.
//   Sending `temperature: 0` "for determinism" therefore failed every call on
//   the very model Cavix recommends by default.
//
//   THINKING. Models that reason before answering spend that reasoning out of
//   the SAME output budget as the answer. A caller asking for 6000 tokens of
//   JSON could get 5500 tokens of private reasoning and half an object.

/**
 * May `temperature` be sent to this Claude model?
 *
 * An allowlist of the older families that take it, not a denylist of the newer
 * ones that do not: a model released next month must work without a code change,
 * and omitting the field is accepted by every model there is.
 */
export function claudeAcceptsTemperature(model: string): boolean {
  return /^claude-(?:3|(?:opus|sonnet|haiku)-4(?:-[0-6])?(?:-\d{8})?$)/i.test(model);
}

/** OpenAI's reasoning families: fixed temperature, and a renamed budget field. */
export function isOpenAIReasoningModel(model: string): boolean {
  return /^(?:gpt-(?:[5-9]|\d{2,})|o\d)/i.test(model);
}

/**
 * Extra output budget for a model that thinks before it answers.
 *
 * A ceiling, not a target: only tokens actually generated are billed. Zero for
 * models that do not think by default, so their requests are unchanged.
 */
export const THINKING_HEADROOM = 16_000;

/** Claude models that think when a request does not mention thinking at all. */
export function claudeThinksByDefault(model: string): boolean {
  return /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:[5-9]|\d{2,})(?:-|$)/i.test(model);
}

/** Gemini 2.5 and later count thinking tokens against `maxOutputTokens`. */
export function geminiThinksByDefault(model: string): boolean {
  return /^gemini-(?:2\.5|[3-9]|\d{2,})/i.test(model);
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/**
 * How long one model call may take. A reasoning model reading a large pull
 * request routinely needs more than two minutes, and a timeout there is
 * reported as a failed review. Just under the 300 seconds at which the runtime's
 * own fetch gives up waiting for response headers.
 */
export const DEFAULT_TIMEOUT_MS = 290_000;
