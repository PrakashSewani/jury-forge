// The `ModelGateway` port (technical-approach §3.4; WP 1-20): how the pipeline asks a model for a
// structured answer, without knowing a provider, a key, an SDK, or a wire format. A step passes the
// id of a provider-model (a catalog row, so never free text), the prompts, and the schema it wants;
// the gateway resolves the key, the route, and the structured-output mode the capability probe
// chose, and returns a value already checked against that schema.
//
// A failure is thrown as the domain's `StepFailure`, so the turn runner's retry policy applies as it
// is: a rate limit or an outage is `transient`, a refused key or a length stop is `terminal`, and an
// input over its cap is `budget`. The `reason` is `provider_<code>` and never carries a provider's
// text. The implementation lives in `apps/server`; `gateway` provides the call itself.

import type { z } from 'zod';

export interface ModelCallInput<T> {
  /** A `provider_models` row id. A model with no passing capability probe is refused. */
  providerModelId: string;
  system: string;
  messages: readonly { role: 'user' | 'assistant'; content: string }[];
  schema: z.ZodType<T>;
  /** Names the schema to the provider. */
  schemaName: string;
  /** Output tokens to allow; clamped to the hard cap of 4,000. */
  maxOutputTokens?: number;
  /** A tighter input cap than the model's own, from the turn's budget. */
  maxInputTokens?: number;
  /** The planner's own token count for the prompt, when it has a better one than four characters a token. */
  inputTokensEstimate?: number;
  timeoutMs?: number;
  /** The job's abort signal: shutdown, fencing, or a superseded turn. */
  signal?: AbortSignal;
}

export interface ModelCallOutput<T> {
  output: T;
  /** The mode the probe chose and the call used: `tool`, `schema`, or `prompt`. */
  mode: string;
  /** The route: `chat` or `messages`. */
  endpoint: string;
  modelId: string;
  finishReason: string | null;
  usage: { input: number; output: number; reasoning: number | null; cacheRead: number | null };
  latencyMs: number;
  /** The prompt mode needed its one repair. */
  repaired: boolean;
  /** What was withheld from the prompt before it was sent: a count per rule, never the secrets. */
  redactions: { total: number; byRule: Record<string, number> };
  /** The redacted request and response of each HTTP call, as artefact ids (a request, then its response). */
  artefactIds: readonly { request: string; response: string }[];
}

export interface ModelGateway {
  complete<T>(input: ModelCallInput<T>): Promise<ModelCallOutput<T>>;
}
