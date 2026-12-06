// One probe run in one mode (ADR-0029): the shared structured call (../structured.ts) with the probe's
// schema and prompts, at most one repair in the prompt mode, and the record of what happened.

import type { ProbeMode, ProbeRun } from '@jury-forge/domain';
import type { LanguageModel, ModelMessage } from 'ai';
import type { Endpoint } from '../providers/types.ts';
import {
  addUse,
  attempt,
  authAbort,
  type CallAbort,
  CallAborted,
  judgeAttempt,
  parseJsonText,
} from '../structured.ts';
import { type ProbeCase, repairPrompt, SYSTEM_PROMPT, userPrompt } from './fixtures.ts';
import { ProbeOutputSchema } from './schema.ts';

/** Why the whole probe stopped: nothing here is about whether a mode works. */
export type ProbeAbort = CallAbort;
export { authAbort, CallAborted as ProbeAborted, parseJsonText };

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
      system: SYSTEM_PROMPT,
      schema: ProbeOutputSchema,
      schemaName: 'review',
      toolDescription: 'Return the review.',
      messages: [...messages, ...extra],
      maxOutputTokens: input.maxOutputTokens,
      signal: signal(),
      outer: input.outer,
    });

  const first = await call();
  let verdict = judgeAttempt(first, ProbeOutputSchema);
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
    verdict = judgeAttempt(second, ProbeOutputSchema);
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
