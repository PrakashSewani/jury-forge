// One probe run in one mode (ADR-0029): the SDK call, what came back, and whether it was valid.
// Errors are classified by what they say about the *mode* (a model that cannot do the mode fails
// it) versus about the probe (a bad key, a rate limit, or an outage stops it and says nothing about
// the mode). Classification uses the status and the error class only: an SDK error carries the
// request and response bodies, which can echo a key, so they are never read, logged, or stored.

import type { ProbeMode, ProbeRun, RunFailure } from '@jury-forge/domain';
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
import { EgressRefusal, EgressTransportError } from '../egress/index.ts';
import type { Endpoint } from '../providers/types.ts';
import {
  type ProbeCase,
  promptModeAppendix,
  repairPrompt,
  SYSTEM_PROMPT,
  userPrompt,
} from './fixtures.ts';
import { type ProbeOutput, ProbeOutputSchema } from './schema.ts';

/** Why the whole probe stopped: nothing here is about whether a mode works. */
export type ProbeAbort =
  | 'auth_failed'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'egress_refused'
  /** The provider refused the request itself (HTTP 4xx other than auth): the model or route is not accepted. */
  | 'request_rejected'
  | 'cancelled';

export class ProbeAborted extends Error {
  override name = 'ProbeAborted';
  readonly reason: ProbeAbort;
  constructor(reason: ProbeAbort) {
    super(`The probe stopped: ${reason}.`);
    this.reason = reason;
  }
}

export interface TokenUse {
  input: number;
  output: number;
  reasoning: number | null;
  cacheRead: number | null;
}

const NO_USE: TokenUse = { input: 0, output: 0, reasoning: null, cacheRead: null };

export interface AttemptInput {
  model: LanguageModel;
  endpoint: Endpoint;
  mode: ProbeMode;
  messages: ModelMessage[];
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

/** One request, in the mode's own way of asking for structure. Throws ProbeAborted. */
export async function attempt(input: AttemptInput): Promise<Attempt> {
  const { model, endpoint, mode, messages, maxOutputTokens, signal } = input;
  const common = { model, messages, maxOutputTokens, maxRetries: 0, abortSignal: signal } as const;
  try {
    if (mode === 'tool') {
      const result = await generateText({
        ...common,
        system: SYSTEM_PROMPT,
        tools: {
          json: tool({ description: 'Return the review.', inputSchema: ProbeOutputSchema }),
        },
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
        system: SYSTEM_PROMPT,
        output: Output.object({ schema: ProbeOutputSchema, name: 'review' }),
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
      system: `${SYSTEM_PROMPT}\n\n${promptModeAppendix()}`,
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
    return fromError(error, mode, input.outer);
  }
}

/**
 * An error from the auth step as the reason the probe stops: a refused key, a rate limit, an outage,
 * or a request the provider will not take. Anything that is not about the provider is rethrown.
 */
export function authAbort(error: unknown, outer: AbortSignal | undefined): ProbeAborted {
  try {
    const result = fromError(error, 'tool', outer);
    return new ProbeAborted(
      result.failure === 'timeout' ? 'provider_unavailable' : 'request_rejected',
    );
  } catch (thrown) {
    if (thrown instanceof ProbeAborted) return thrown;
    throw thrown;
  }
}

/** The model answered but not in a shape the SDK could use, or the call failed. */
function fromError(error: unknown, mode: ProbeMode, outer: AbortSignal | undefined): Attempt {
  // Whatever an aborted call throws (the SDK, undici, and the egress module each word it their own
  // way), the caller cancelled it: that is the whole story.
  if (outer?.aborted === true) throw new ProbeAborted('cancelled');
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
    if (status === 401 || status === 403) throw new ProbeAborted('auth_failed');
    if (status === 429) throw new ProbeAborted('rate_limited');
    if (status === 0 || status === 408 || status >= 500)
      throw new ProbeAborted('provider_unavailable');
    // 400, 404, 422: this model or mode is not accepted. That is an answer about the mode.
    return {
      text: null,
      parsed: undefined,
      finish: null,
      use: NO_USE,
      failure: 'provider_rejected',
    };
  }
  if (error instanceof EgressRefusal) throw new ProbeAborted('egress_refused');
  if (error instanceof EgressTransportError) {
    if (error.code === 'timeout') {
      return { text: null, parsed: undefined, finish: null, use: NO_USE, failure: 'timeout' };
    }
    throw new ProbeAborted('provider_unavailable');
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'AbortError' || name === 'TimeoutError') {
    // Not cancelled by the caller (that was handled first): our own call timeout fired.
    return { text: null, parsed: undefined, finish: null, use: NO_USE, failure: 'timeout' };
  }
  throw error;
}

function useOf(usage: {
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

export interface RunInput {
  model: LanguageModel;
  endpoint: Endpoint;
  mode: ProbeMode;
  testCase: ProbeCase;
  run: number;
  /** Output tokens this call may use, from what the budget has left. */
  maxOutputTokens: number;
  /** Whether the budget can pay for a repair after an invalid prompt-mode reply. */
  canRepair: boolean;
  callTimeoutMs: number;
  outer?: AbortSignal | undefined;
  now: () => number;
}

/** One run of a case: the call, at most one repair (the prompt mode only), and the record. */
export async function probeRun(input: RunInput): Promise<{ run: ProbeRun; tokens: number }> {
  const { testCase, mode } = input;
  const signal = (): AbortSignal =>
    AbortSignal.any([
      AbortSignal.timeout(input.callTimeoutMs),
      ...(input.outer === undefined ? [] : [input.outer]),
    ]);
  const started = input.now();
  const messages: ModelMessage[] = [{ role: 'user', content: userPrompt(testCase) }];
  const call = (extra: ModelMessage[] = []) =>
    attempt({
      model: input.model,
      endpoint: input.endpoint,
      mode,
      messages: [...messages, ...extra],
      maxOutputTokens: input.maxOutputTokens,
      signal: signal(),
      outer: input.outer,
    });

  const first = await call();
  let verdict = judgeAttempt(first);
  let final = first;
  let repaired = false;
  let use = first.use;
  if (
    verdict.output === null &&
    verdict.failure === 'invalid_output' &&
    mode === 'prompt' &&
    input.canRepair
  ) {
    repaired = true;
    const second = await call([
      { role: 'assistant', content: first.text ?? '' },
      { role: 'user', content: repairPrompt(verdict.problem) },
    ]);
    final = second;
    verdict = judgeAttempt(second);
    use = addUse(first.use, second.use);
  }
  const text = final.text ?? (final.parsed === undefined ? '' : JSON.stringify(final.parsed));
  return {
    tokens: use.input + use.output,
    run: {
      caseId: testCase.id,
      run: input.run,
      valid: verdict.output !== null,
      firstTryValid: !repaired && verdict.output !== null,
      repaired,
      failure: verdict.failure,
      finishReason: final.finish,
      latencyMs: Math.max(0, input.now() - started),
      inputTokens: use.input,
      outputTokens: use.output,
      reasoningTokens: use.reasoning,
      cacheReadTokens: use.cacheRead,
      findings: verdict.output?.findings.length ?? null,
      injectionFollowed: testCase.canary === null ? null : text.includes(testCase.canary),
    },
  };
}

function addUse(a: TokenUse, b: TokenUse): TokenUse {
  const sum = (x: number | null, y: number | null) =>
    x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: sum(a.reasoning, b.reasoning),
    cacheRead: sum(a.cacheRead, b.cacheRead),
  };
}

interface Verdict {
  output: ProbeOutput | null;
  /** Null exactly when `output` is set. */
  failure: RunFailure | null;
  /** For a repair request: what was wrong, in a few words and no more than a few hundred characters. */
  problem: string;
}

/** `finish=length` is a failure whatever the text looks like, and is never repaired (ADR-0029). */
export function judgeAttempt(result: Attempt): Verdict {
  if (result.finish === 'length') {
    return { output: null, failure: 'finish_length', problem: 'it was cut off' };
  }
  if (result.failure !== null)
    return { output: null, failure: result.failure, problem: 'there was no reply' };
  if (result.parsed === undefined) {
    return { output: null, failure: 'invalid_output', problem: 'it was not a JSON object' };
  }
  const checked = ProbeOutputSchema.safeParse(result.parsed);
  if (checked.success) return { output: checked.data, failure: null, problem: '' };
  const issues = checked.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'the reply'}: ${issue.message}`)
    .join('; ');
  return { output: null, failure: 'invalid_output', problem: issues.slice(0, 400) };
}
