// One structured-output call through the AI SDK, in one of the three modes (ADR-0029): the shared
// core of the capability probe and of `complete()`. The caller gives the schema, the prompts, and the
// mode; this asks for structure that way, classifies what happens, and judges the answer against the
// schema. It never reads a response or request body of an SDK error: those can echo a key, so errors
// are classified by status and class only, and only a `Retry-After` header is read.

import type { ProbeMode, RunFailure } from '@jury-forge/domain';
import {
  APICallError,
  generateText,
  type LanguageModel,
  type ModelMessage,
  NoObjectGeneratedError,
  Output,
  ToolChoiceViolationError,
  tool,
} from 'ai';
import { z } from 'zod';
import { EgressRefusal, EgressTransportError } from './egress/index.ts';
import type { Endpoint } from './providers/types.ts';

/** Why a call (or a whole probe) stopped for a reason that is about the provider, not the answer. */
export type CallAbort =
  | 'auth_failed'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'egress_refused'
  /** The provider refused the request itself (HTTP 4xx other than auth): the model or route is not accepted. */
  | 'request_rejected'
  | 'cancelled';

export class CallAborted extends Error {
  override name = 'CallAborted';
  readonly reason: CallAbort;
  /** From a 429's `Retry-After` header, in seconds, when there was one. */
  readonly retryAfterSeconds: number | null;
  constructor(reason: CallAbort, retryAfterSeconds: number | null = null) {
    super(`The call stopped: ${reason}.`);
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface TokenUse {
  input: number;
  output: number;
  reasoning: number | null;
  cacheRead: number | null;
}

export const NO_USE: TokenUse = { input: 0, output: 0, reasoning: null, cacheRead: null };

export interface AttemptInput {
  model: LanguageModel;
  endpoint: Endpoint;
  mode: ProbeMode;
  system: string;
  messages: ModelMessage[];
  schema: z.ZodType;
  /** Names the schema to providers that use it as guidance (a tool or response-format name). */
  schemaName: string;
  /** What the forced tool is for, in a few words. */
  toolDescription: string;
  maxOutputTokens: number;
  signal: AbortSignal;
  /** The caller's own signal, to tell a cancel from our timeout. */
  outer?: AbortSignal | undefined;
}

export interface Attempt {
  /** The raw text of the answer, when there was any. */
  text: string | null;
  /** The structured value, as the SDK or this code parsed it; `undefined` when there was none. */
  parsed: unknown;
  finish: string | null;
  use: TokenUse;
  failure: RunFailure | null;
}

/** The prompt mode's instruction: the schema, in the prompt, with the rules for a bare JSON object. */
export function promptAppendix(schema: z.ZodType): string {
  return [
    'Reply with one JSON object that matches this JSON Schema exactly.',
    'No other text, no markdown fence, and no keys the schema does not name.',
    JSON.stringify(z.toJSONSchema(schema)),
  ].join('\n');
}

/** The one repair request of the prompt mode: the model's own reply, and what was wrong with it. */
export function repairPrompt(problem: string): string {
  return `That reply was not valid: ${problem}\nReply again with only the corrected JSON object.`;
}

/** One request, in the mode's own way of asking for structure. Throws CallAborted. */
export async function attempt(input: AttemptInput): Promise<Attempt> {
  const { model, endpoint, mode, messages, maxOutputTokens, signal, schema } = input;
  const common = { model, messages, maxOutputTokens, maxRetries: 0, abortSignal: signal } as const;
  try {
    if (mode === 'tool') {
      const result = await generateText({
        ...common,
        system: input.system,
        tools: { json: tool({ description: input.toolDescription, inputSchema: schema }) },
        toolChoice: { type: 'tool', toolName: 'json' },
      });
      const call = result.toolCalls.find((c) => c.toolName === 'json');
      return {
        text: result.text === '' ? null : result.text,
        parsed: call?.input,
        finish: result.finishReason,
        use: useOf(result.usage),
        failure: call === undefined ? 'no_output' : null,
      };
    }
    if (mode === 'schema') {
      const result = await generateText({
        ...common,
        system: input.system,
        output: Output.object({ schema, name: input.schemaName }),
        ...(endpoint === 'messages'
          ? { providerOptions: { anthropic: { structuredOutputMode: 'outputFormat' } } }
          : {}),
      });
      return {
        text: result.text,
        parsed: result.output,
        finish: result.finishReason,
        use: useOf(result.usage),
        failure: null,
      };
    }
    const result = await generateText({
      ...common,
      system: `${input.system}\n\n${promptAppendix(schema)}`,
      ...(endpoint === 'chat' ? { output: Output.json() } : {}),
    });
    const parsed = parseJsonText(result.text);
    return {
      text: result.text,
      parsed: parsed.ok ? parsed.value : undefined,
      finish: result.finishReason,
      use: useOf(result.usage),
      failure: null,
    };
  } catch (error) {
    return fromError(error, input.mode, input.outer);
  }
}

/**
 * An error from a minimal call as the reason the call stops: a refused key, a rate limit, an outage,
 * or a request the provider will not take. Anything that is not about the provider is rethrown.
 */
export function authAbort(error: unknown, outer: AbortSignal | undefined): CallAborted {
  try {
    const result = fromError(error, 'tool', outer);
    return new CallAborted(
      result.failure === 'timeout' ? 'provider_unavailable' : 'request_rejected',
    );
  } catch (thrown) {
    if (thrown instanceof CallAborted) return thrown;
    throw thrown;
  }
}

/** The model answered but not in a shape the SDK could use, or the call failed. */
export function fromError(
  error: unknown,
  mode: ProbeMode,
  outer: AbortSignal | undefined,
): Attempt {
  // Whatever an aborted call throws (the SDK, undici, and the egress module each word it their own
  // way), the caller cancelled it: that is the whole story.
  if (outer?.aborted === true) throw new CallAborted('cancelled');
  if (NoObjectGeneratedError.isInstance(error)) {
    const parsed = mode === 'prompt' ? parseJsonText(error.text ?? '') : { ok: false as const };
    return {
      text: error.text ?? null,
      parsed: parsed.ok ? parsed.value : undefined,
      finish: error.finishReason ?? null,
      use: error.usage === undefined ? NO_USE : useOf(error.usage),
      failure: null,
    };
  }
  if (ToolChoiceViolationError.isInstance(error)) {
    return {
      text: null,
      parsed: undefined,
      finish: error.finishReason ?? null,
      use: NO_USE,
      failure: 'no_output',
    };
  }
  if (APICallError.isInstance(error)) {
    const status = error.statusCode ?? 0;
    if (status === 401 || status === 403) throw new CallAborted('auth_failed');
    if (status === 429) throw new CallAborted('rate_limited', retryAfter(error.responseHeaders));
    if (status === 0 || status === 408 || status >= 500)
      throw new CallAborted('provider_unavailable');
    // 400, 404, 422: this model or mode is not accepted. That is an answer about the mode.
    return {
      text: null,
      parsed: undefined,
      finish: null,
      use: NO_USE,
      failure: 'provider_rejected',
    };
  }
  if (error instanceof EgressRefusal) throw new CallAborted('egress_refused');
  if (error instanceof EgressTransportError) {
    if (error.code === 'timeout') {
      return { text: null, parsed: undefined, finish: null, use: NO_USE, failure: 'timeout' };
    }
    throw new CallAborted('provider_unavailable');
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'AbortError' || name === 'TimeoutError') {
    // Not cancelled by the caller (that was handled first): our own call timeout fired.
    return { text: null, parsed: undefined, finish: null, use: NO_USE, failure: 'timeout' };
  }
  throw error;
}

/** `Retry-After` as seconds, from the one header this code reads off a provider error. */
function retryAfter(headers: Record<string, string> | undefined): number | null {
  const raw = headers?.['retry-after'];
  if (raw === undefined) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(Math.ceil(seconds), 3600) : null;
}

export function useOf(usage: {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  inputTokenDetails: { cacheReadTokens: number | undefined };
  outputTokenDetails: { reasoningTokens: number | undefined };
}): TokenUse {
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    reasoning: usage.outputTokenDetails.reasoningTokens ?? null,
    cacheRead: usage.inputTokenDetails.cacheReadTokens ?? null,
  };
}

export function addUse(a: TokenUse, b: TokenUse): TokenUse {
  const sum = (x: number | null, y: number | null) =>
    x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: sum(a.reasoning, b.reasoning),
    cacheRead: sum(a.cacheRead, b.cacheRead),
  };
}

/** A JSON object, with or without a markdown fence around it; anything else is not a reply. */
export function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  let body = text.trim();
  const fence = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(body);
  if (fence?.[1] !== undefined) body = fence[1].trim();
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

export interface Verdict<T> {
  output: T | null;
  /** Null exactly when `output` is set. */
  failure: RunFailure | null;
  /** For a repair request: what was wrong, in a few words and no more than a few hundred characters. */
  problem: string;
}

/** `finish=length` is a failure whatever the text looks like, and is never repaired (ADR-0029). */
export function judgeAttempt<T>(result: Attempt, schema: z.ZodType<T>): Verdict<T> {
  if (result.finish === 'length') {
    return { output: null, failure: 'finish_length', problem: 'it was cut off' };
  }
  if (result.failure !== null)
    return { output: null, failure: result.failure, problem: 'there was no reply' };
  if (result.parsed === undefined) {
    return { output: null, failure: 'invalid_output', problem: 'it was not a JSON object' };
  }
  const checked = schema.safeParse(result.parsed);
  if (checked.success) return { output: checked.data, failure: null, problem: '' };
  const issues = checked.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'the reply'}: ${issue.message}`)
    .join('; ');
  return { output: null, failure: 'invalid_output', problem: issues.slice(0, 400) };
}
