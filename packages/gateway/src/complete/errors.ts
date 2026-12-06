// What a model call can fail with, as the turn runner needs to see it (job-pipeline.md, "Retries
// and failure classes"): a stable code, and the class that decides retry. The message is ours: it
// never holds a provider's text, a header, or the key, and the codes are the ones a user is shown.

import { type FailureKind, StepFailure } from '@jury-forge/domain';
import type { Exchange } from './capture.ts';

export type ModelCallErrorCode =
  /** The key was refused. */
  | 'auth_failed'
  /** The provider will not take this model, route, or request (HTTP 400, 404, 422). */
  | 'provider_rejected'
  /** `finish=length`: the answer was cut off. Never repaired (ADR-0029). */
  | 'finish_length'
  /** Still not valid against the schema after the one repair the prompt mode gets. */
  | 'invalid_output'
  /** The model did not call the forced tool, or sent nothing usable. */
  | 'no_output'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'timeout'
  | 'egress_refused'
  /** This provider's own limit kept the call waiting past its patience (the limiter). */
  | 'queue_timeout'
  /** The prompt is over the input cap (Q-031): the turn stops on its budget. */
  | 'over_input_cap'
  | 'cancelled';

const KINDS: Record<ModelCallErrorCode, FailureKind> = {
  auth_failed: 'terminal',
  provider_rejected: 'terminal',
  finish_length: 'terminal',
  invalid_output: 'terminal',
  no_output: 'terminal',
  egress_refused: 'terminal',
  rate_limited: 'transient',
  provider_unavailable: 'transient',
  timeout: 'transient',
  queue_timeout: 'transient',
  over_input_cap: 'budget',
  // A cancel is an abort: the runner rethrows it and never finishes the turn on it.
  cancelled: 'transient',
};

export class ModelCallError extends Error {
  override name = 'ModelCallError';
  readonly code: ModelCallErrorCode;
  /** `transient` retries, `terminal` ends the turn, `budget` stops it on a hard cap. */
  readonly kind: FailureKind;
  /** From a 429's `Retry-After`, when the provider sent one. */
  readonly retryAfterSeconds: number | null;
  /** What was sent and received before it failed, redacted, for the turn's record. */
  readonly exchanges: readonly Exchange[];
  /** Input and output tokens spent before the failure. */
  readonly tokens: number;

  constructor(
    code: ModelCallErrorCode,
    options: {
      retryAfterSeconds?: number | null;
      exchanges?: readonly Exchange[];
      tokens?: number;
    } = {},
  ) {
    super(MESSAGES[code]);
    this.code = code;
    this.kind = KINDS[code];
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.exchanges = options.exchanges ?? [];
    this.tokens = options.tokens ?? 0;
  }

  /** The failure the turn runner decides on (`decideFailure`). */
  toStepFailure(): StepFailure {
    return new StepFailure(this.kind, `provider_${this.code}`, this.message, { cause: this });
  }
}

const MESSAGES: Record<ModelCallErrorCode, string> = {
  auth_failed: 'The provider refused the key.',
  provider_rejected: 'The provider did not accept the request for this model.',
  finish_length: 'The model ran out of output tokens before it finished.',
  invalid_output: 'The model’s answer did not match the required schema, even after one repair.',
  no_output: 'The model did not return the structured answer that was asked for.',
  rate_limited: 'The provider is rate limiting this key.',
  provider_unavailable: 'The provider could not be reached or reported an error.',
  timeout: 'The model did not answer in time.',
  egress_refused: 'The address was refused by the egress rule.',
  queue_timeout: 'The provider’s own call limit kept this call waiting too long.',
  over_input_cap: 'The prompt is larger than the input cap for this model.',
  cancelled: 'The call was cancelled.',
};
