// The hard per-call caps on a model call (Q-031, owner decision 2026-11-28; technical-approach §14):
// output at most 4,000 tokens, input at most the smaller of 70 % of the bound model's context window
// and 100,000 tokens. A cap that is hit stops the turn; it is never worked around by trimming the
// prompt silently. Pure: the gateway enforces them, and the planner sizes its fit with the same rule.

export const MAX_OUTPUT_TOKENS_PER_CALL = 4_000;
export const MAX_INPUT_TOKENS_PER_CALL = 100_000;
/** The share of a model's context window a prompt may fill. */
export const INPUT_CONTEXT_SHARE = 0.7;
/** The cap for a model whose context window is unknown: conservative, since nothing says it is larger. */
export const UNKNOWN_CONTEXT_INPUT_CAP = 32_000;

/** The most input tokens one call may carry to a model with this context window. */
export function inputTokenCap(contextWindow: number | null): number {
  if (contextWindow === null) return UNKNOWN_CONTEXT_INPUT_CAP;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return UNKNOWN_CONTEXT_INPUT_CAP;
  return Math.min(Math.floor(contextWindow * INPUT_CONTEXT_SHARE), MAX_INPUT_TOKENS_PER_CALL);
}

/** The output tokens a call may ask for: what was asked, never above the hard cap, at least 1. */
export function outputTokenCap(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return MAX_OUTPUT_TOKENS_PER_CALL;
  return Math.max(1, Math.min(Math.floor(requested), MAX_OUTPUT_TOKENS_PER_CALL));
}
