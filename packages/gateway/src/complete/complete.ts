// The gateway's `complete()` (technical-approach §3.4; WP 1-20): one model call that returns a value
// checked against a schema, or fails with a code the turn runner can act on. Everything the plan
// asks of it lives here:
// - the AI SDK inside, reached through the egress module, with the structured-output mode the
//   capability probe chose (ADR-0029): never the SDK's or the provider's claimed default;
// - one repair attempt, in the prompt mode only; `finish=length` fails and is never repaired;
// - a per-provider limit (a token bucket and a ceiling on calls in flight);
// - hard caps: at most 4,000 output tokens, and an input over the cap stops the turn on its budget
//   before any request is made (Q-031);
// - a copy of every request and response, redacted, for the turn's record.
//
// The key is resolved by the caller's `resolve` from a provider-model id and lives only for the call:
// the pipeline passes ids, never keys. Errors carry codes and the exchanges, never a provider's text.

import { inputTokenCap, outputTokenCap, type ProbeMode, type RunFailure } from '@jury-forge/domain';
import type { ModelMessage } from 'ai';
import { z } from 'zod';
import type { Egress } from '../egress/index.ts';
import { egressFetch } from '../probe/egress-fetch.ts';
import { probeModel } from '../probe/model.ts';
import type { Adapter } from '../providers/adapter.ts';
import type { Endpoint } from '../providers/types.ts';
import {
  addUse,
  attempt,
  type CallAbort,
  CallAborted,
  judgeAttempt,
  repairPrompt,
  type TokenUse,
} from '../structured.ts';
import { captureFetch, type Exchange, type Redact } from './capture.ts';
import { ModelCallError, type ModelCallErrorCode } from './errors.ts';
import { ProviderLimiter, QueueTimeoutError } from './limiter.ts';

export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

/** A provider-model, resolved for one call. The caller closes nothing: `complete` closes `egress`. */
export interface ResolvedModel {
  /** The limiter's key: calls to one provider share a turn. */
  providerId: string;
  adapter: Adapter;
  endpoint: Endpoint;
  modelId: string;
  key: string | null;
  /** The mode the capability probe chose for this model and route. */
  mode: ProbeMode;
  contextWindow: number | null;
  egress: Egress;
}

export interface GatewayOptions {
  /**
   * Finds the model for a provider-model id, opens its key, and builds its egress. It refuses a model
   * that is not bindable (no passing probe), by throwing: `complete` never guesses a mode.
   */
  resolve: (providerModelId: string) => Promise<ResolvedModel>;
  limiter?: ProviderLimiter;
  /** Applied to the stored copy of every request and response. */
  redact?: Redact;
  /**
   * Runs over the system prompt and every message before the request is built, so what a provider is
   * sent has had its secrets withheld (security.md T-02; WP 1-22). Its counts come back on the result.
   */
  scrub?: (text: string) => { text: string; counts: Record<string, number> };
  now?: () => number;
}

export interface CompleteRequest<T> {
  providerModelId: string;
  system: string;
  messages: readonly { role: 'user' | 'assistant'; content: string }[];
  schema: z.ZodType<T>;
  /** Names the schema to the provider (a tool or response-format name). */
  schemaName: string;
  toolDescription?: string;
  /** Output tokens to allow; clamped to the hard cap of 4,000. */
  maxOutputTokens?: number;
  /** A tighter input cap than the model's own, from the turn's budget. */
  maxInputTokens?: number;
  /** Replaces the estimate (four characters to a token) when the planner has a better count. */
  inputTokensEstimate?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CompleteResult<T> {
  output: T;
  mode: ProbeMode;
  endpoint: Endpoint;
  modelId: string;
  finishReason: string | null;
  usage: TokenUse;
  latencyMs: number;
  /** The prompt mode needed its one repair. */
  repaired: boolean;
  /** What crossed the wire, redacted, one per HTTP request (two when repaired). */
  exchanges: readonly Exchange[];
  /** What was withheld from the prompt before it was sent: a count per rule, never the secrets. */
  redactions: { total: number; byRule: Record<string, number> };
}

export interface Gateway {
  complete<T>(request: CompleteRequest<T>): Promise<CompleteResult<T>>;
}

export function createGateway(options: GatewayOptions): Gateway {
  const limiter = options.limiter ?? new ProviderLimiter();
  const now = options.now ?? Date.now;

  async function complete<T>(request: CompleteRequest<T>): Promise<CompleteResult<T>> {
    const target = await options.resolve(request.providerModelId);
    try {
      return await run(target, request);
    } finally {
      await target.egress.close();
    }
  }

  async function run<T>(
    target: ResolvedModel,
    request: CompleteRequest<T>,
  ): Promise<CompleteResult<T>> {
    // What a provider is sent has had its secrets withheld first (security.md T-02; WP 1-22).
    const byRule: Record<string, number> = {};
    const clean = (text: string): string => {
      if (options.scrub === undefined) return text;
      const scrubbed = options.scrub(text);
      for (const [rule, n] of Object.entries(scrubbed.counts))
        byRule[rule] = (byRule[rule] ?? 0) + n;
      return scrubbed.text;
    };
    const system = clean(request.system);
    const prompt = request.messages.map((m) => ({ role: m.role, content: clean(m.content) }));
    const cap = Math.min(
      request.maxInputTokens ?? Number.POSITIVE_INFINITY,
      inputTokenCap(target.contextWindow),
    );
    if (
      (request.inputTokensEstimate ??
        estimateInput({ system, messages: prompt, schema: request.schema })) > cap
    ) {
      throw new ModelCallError('over_input_cap');
    }
    const timeoutMs = request.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const capture = captureFetch(
      egressFetch(target.egress, { timeoutMs, maxBytes: RESPONSE_MAX_BYTES }),
      {
        ...(options.redact === undefined ? {} : { redact: options.redact }),
        now,
      },
    );
    let used: TokenUse = { input: 0, output: 0, reasoning: null, cacheRead: null };
    const fail = (
      code: ModelCallErrorCode,
      retryAfterSeconds: number | null = null,
    ): ModelCallError =>
      new ModelCallError(code, {
        retryAfterSeconds,
        exchanges: capture.exchanges,
        tokens: used.input + used.output,
      });

    let release: () => void;
    try {
      release = await limiter.acquire(target.providerId, request.signal);
    } catch (error) {
      if (error instanceof QueueTimeoutError) throw fail('queue_timeout');
      if (request.signal?.aborted === true) throw fail('cancelled');
      throw error;
    }
    const started = now();
    try {
      const model = probeModel({
        adapter: target.adapter,
        endpoint: target.endpoint,
        modelId: target.modelId,
        key: target.key,
        fetch: capture.fetch,
        nativeSchema: target.mode === 'schema',
      });
      const messages: ModelMessage[] = prompt.map((m) => ({ role: m.role, content: m.content }));
      const call = (extra: ModelMessage[] = []) =>
        attempt({
          model,
          endpoint: target.endpoint,
          mode: target.mode,
          system,
          messages: [...messages, ...extra],
          schema: request.schema,
          schemaName: request.schemaName,
          toolDescription: request.toolDescription ?? 'Return the answer.',
          maxOutputTokens: outputTokenCap(request.maxOutputTokens),
          signal: AbortSignal.any([
            AbortSignal.timeout(timeoutMs),
            ...(request.signal === undefined ? [] : [request.signal]),
          ]),
          outer: request.signal,
        });

      let last = await call();
      used = addUse(used, last.use);
      let verdict = judgeAttempt(last, request.schema);
      let repaired = false;
      // One repair, and only in the prompt mode, which has no schema in the request itself.
      if (
        verdict.output === null &&
        verdict.failure === 'invalid_output' &&
        target.mode === 'prompt'
      ) {
        repaired = true;
        last = await call([
          { role: 'assistant', content: last.text ?? '' },
          { role: 'user', content: repairPrompt(verdict.problem) },
        ]);
        used = addUse(used, last.use);
        verdict = judgeAttempt(last, request.schema);
      }
      if (verdict.output === null) throw fail(codeOfFailure(verdict.failure ?? 'invalid_output'));
      return {
        output: verdict.output,
        mode: target.mode,
        endpoint: target.endpoint,
        modelId: target.modelId,
        finishReason: last.finish,
        usage: used,
        latencyMs: Math.max(0, now() - started),
        repaired,
        exchanges: capture.exchanges,
        redactions: { total: Object.values(byRule).reduce((sum, n) => sum + n, 0), byRule },
      };
    } catch (error) {
      if (error instanceof ModelCallError) throw error;
      if (error instanceof CallAborted)
        throw fail(codeOfAbort(error.reason), error.retryAfterSeconds);
      throw error;
    } finally {
      release();
    }
  }

  return { complete };
}

/** Four characters to a token, over what is sent: the prompts, and the schema every mode carries. */
export function estimateInput(
  request: Pick<CompleteRequest<unknown>, 'system' | 'messages' | 'schema'>,
): number {
  const chars =
    request.system.length +
    request.messages.reduce((sum, m) => sum + m.content.length, 0) +
    JSON.stringify(z.toJSONSchema(request.schema)).length;
  return Math.ceil(chars / 4);
}

function codeOfFailure(failure: RunFailure): ModelCallErrorCode {
  return failure;
}

function codeOfAbort(reason: CallAbort): ModelCallErrorCode {
  return reason === 'request_rejected' ? 'provider_rejected' : reason;
}
