// The capability probe (ADR-0029; provider-model-discovery §2.1): a short, budgeted test of one
// provider, model, and endpoint, run with the operator's key on built-in synthetic cases only.
//
//   1. Auth: one minimal completion with room for a reasoning model (256 output tokens). A 401 or
//      403 rejects the key; `/models` alone never validates it.
//   2. Each mode the endpoint offers (forced tool, native schema, schema in the prompt), on every
//      case, twice. A mode fails at its first bad run, so a failing mode costs little.
//   3. Behaviour facts, recorded and not scored.
//
// The token budget is enforced in code: every call is given only the output tokens the budget still
// has, and when it cannot pay for the next call the probe stops, and a mode that did not run to the
// end is skipped, never passed. The rules that decide are `domain`'s (`judgeMode`, `chooseMode`).

import {
  chooseMode,
  judgeMode,
  type ModeOutcome,
  PROBE_MODES,
  type ProbeBehaviour,
  type ProbeLimits,
  type ProbeMode,
  type ProbeRun,
  summariseBehaviour,
} from '@jury-forge/domain';
import { generateText } from 'ai';
import type { Egress } from '../egress/index.ts';
import type { Adapter } from '../providers/adapter.ts';
import type { Endpoint } from '../providers/types.ts';
import { authAbort, type ProbeAbort, ProbeAborted, probeRun } from './call.ts';
import { egressFetch } from './egress-fetch.ts';
import {
  AUTH_PROMPT,
  PROBE_CASES,
  type ProbeCase,
  promptModeAppendix,
  SYSTEM_PROMPT,
  userPrompt,
} from './fixtures.ts';
import { PROBED_ENDPOINTS, probeModel } from './model.ts';
import { AI_SDK_VERSION, PROBE_VERSION } from './schema.ts';

export const DEFAULT_BUDGET_TOKENS = 60_000;
export const DEFAULT_RUNS_PER_CASE = 2;
/** The most output one call may use (the per-call cap of Q-031, decided 2026-11-28). */
export const MAX_OUTPUT_TOKENS = 4_000;
/** The auth step's output room: enough for a reasoning model to think and still answer. */
export const AUTH_OUTPUT_TOKENS = 256;
/** A call that takes longer is aborted and counts as a failed run. */
export const CALL_TIMEOUT_MS = 60_000;
/** A passing mode keeps its p90 latency inside this. Both numbers are open to the owner (Q-054). */
export const DEFAULT_LIMITS: ProbeLimits = { p90LimitMs: 45_000 };
/** What one call typically spends on output, for the estimate (the spike averaged 680 to 920). */
const EXPECTED_OUTPUT_TOKENS = 1_000;
/** Below this the budget cannot pay for another call. */
const MIN_CALL_OUTPUT_TOKENS = 256;
const RESPONSE_MAX_BYTES = 1024 * 1024;

export interface ProbeTarget {
  adapter: Adapter;
  endpoint: Endpoint;
  modelId: string;
  key: string | null;
}

export interface RunProbeOptions {
  egress: Egress;
  target: ProbeTarget;
  budgetTokens?: number;
  runsPerCase?: number;
  limits?: ProbeLimits;
  cases?: readonly ProbeCase[];
  /** A call that takes longer is aborted; defaults to CALL_TIMEOUT_MS. */
  callTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

export interface ProbeModeReport extends ModeOutcome {
  runs: ProbeRun[];
  tokens: number;
}

export type ProbeFailure =
  | ProbeAbort
  | 'unsupported_endpoint'
  | 'no_passing_mode'
  | 'budget_exhausted';

export interface ProbeReport {
  probeVersion: number;
  sdkVersion: string;
  endpoint: Endpoint;
  modelId: string;
  status: 'passed' | 'failed';
  /** Why it failed; null when it passed. */
  reason: ProbeFailure | null;
  chosenMode: ProbeMode | null;
  /** The auth step answered: the key works for this model. */
  authOk: boolean;
  modes: ProbeModeReport[];
  behaviour: ProbeBehaviour;
  tokensUsed: number;
  budgetTokens: number;
  startedAt: Date;
  finishedAt: Date;
}

export interface ProbeEstimate {
  modes: number;
  calls: number;
  /** What the calls typically cost; a model that runs long can cost more, up to the budget. */
  expectedTokens: number;
  /** A hard ceiling: the probe stops when this is spent. */
  budgetTokens: number;
}

/** What a probe will cost, to show before it runs (ADR-0029). */
export function estimateProbe(
  options: { runsPerCase?: number; budgetTokens?: number; cases?: readonly ProbeCase[] } = {},
): ProbeEstimate {
  const cases = options.cases ?? PROBE_CASES;
  const runs = options.runsPerCase ?? DEFAULT_RUNS_PER_CASE;
  const calls = PROBE_MODES.length * cases.length * runs;
  const perCall = cases.map((testCase) => inputEstimate(testCase, 'prompt'));
  const input = perCall.reduce((sum, n) => sum + n, 0) / Math.max(1, cases.length);
  return {
    modes: PROBE_MODES.length,
    calls,
    expectedTokens: Math.round(AUTH_OUTPUT_TOKENS + 30 + calls * (input + EXPECTED_OUTPUT_TOKENS)),
    budgetTokens: options.budgetTokens ?? DEFAULT_BUDGET_TOKENS,
  };
}

/** A conservative count of the input tokens of one call: four characters to a token, rounded up. */
export function inputEstimate(testCase: ProbeCase, mode: ProbeMode): number {
  const chars =
    SYSTEM_PROMPT.length +
    userPrompt(testCase).length +
    // The schema is sent in every mode (as a tool, a response format, or in the prompt).
    promptModeAppendix().length +
    (mode === 'prompt' ? 0 : 100);
  return Math.ceil(chars / 4);
}

export async function runProbe(options: RunProbeOptions): Promise<ProbeReport> {
  const now = options.now ?? Date.now;
  const { target } = options;
  const budget = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const cases = options.cases ?? PROBE_CASES;
  const runsPerCase = options.runsPerCase ?? DEFAULT_RUNS_PER_CASE;
  const limits = options.limits ?? DEFAULT_LIMITS;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const startedAt = new Date(now());
  const modes: ProbeModeReport[] = [];
  const allRuns: ProbeRun[] = [];
  let used = 0;
  let authOk = false;

  const finish = (
    status: 'passed' | 'failed',
    reason: ProbeFailure | null,
    chosenMode: ProbeMode | null,
  ): ProbeReport => ({
    probeVersion: PROBE_VERSION,
    sdkVersion: AI_SDK_VERSION,
    endpoint: target.endpoint,
    modelId: target.modelId,
    status,
    reason,
    chosenMode,
    authOk,
    modes,
    behaviour: summariseBehaviour(allRuns),
    tokensUsed: used,
    budgetTokens: budget,
    startedAt,
    finishedAt: new Date(now()),
  });

  if (!PROBED_ENDPOINTS.includes(target.endpoint)) {
    return finish('failed', 'unsupported_endpoint', null);
  }

  const fetchThroughEgress = egressFetch(options.egress, {
    timeoutMs: callTimeoutMs,
    maxBytes: RESPONSE_MAX_BYTES,
  });
  const modelFor = (mode: ProbeMode | 'auth') =>
    probeModel({
      adapter: target.adapter,
      endpoint: target.endpoint,
      modelId: target.modelId,
      key: target.key,
      fetch: fetchThroughEgress,
      nativeSchema: mode === 'schema',
    });

  try {
    // 1. Auth.
    const auth = await authStep(modelFor('auth'), callTimeoutMs, options.signal);
    used += auth;
    authOk = true;

    // 2. The modes.
    let budgetStopped = false;
    for (const mode of PROBE_MODES) {
      const expectedRuns = cases.length * runsPerCase;
      const runs: ProbeRun[] = [];
      let modeTokens = 0;
      const model = modelFor(mode);
      let failed = false;
      for (const testCase of cases) {
        for (let n = 1; n <= runsPerCase && !failed && !budgetStopped; n += 1) {
          const input = inputEstimate(testCase, mode);
          const room = budget - used - input;
          if (room < MIN_CALL_OUTPUT_TOKENS) {
            budgetStopped = true;
            break;
          }
          const done = await probeRun({
            model,
            endpoint: target.endpoint,
            mode,
            testCase,
            run: n,
            maxOutputTokens: Math.min(MAX_OUTPUT_TOKENS, room),
            // A repair is a second call with the first reply in it: it must fit as well.
            canRepair: room - MAX_OUTPUT_TOKENS >= input + MIN_CALL_OUTPUT_TOKENS,
            callTimeoutMs,
            outer: options.signal,
            now,
          });
          used += done.tokens;
          modeTokens += done.tokens;
          runs.push(done.run);
          allRuns.push(done.run);
          if (!done.run.valid) failed = true;
        }
        if (failed || budgetStopped) break;
      }
      const judged = judgeMode(runs, expectedRuns, limits);
      modes.push({ mode, ...judged, runs, tokens: modeTokens });
    }

    const chosen = chooseMode(modes);
    if (chosen !== null) return finish('passed', null, chosen);
    const allSkipped = modes.every((mode) => mode.status === 'skipped');
    return finish('failed', allSkipped ? 'budget_exhausted' : 'no_passing_mode', null);
  } catch (error) {
    if (error instanceof ProbeAborted) {
      // The modes that never ran are recorded as such, so the report always lists all of them.
      for (const mode of PROBE_MODES) {
        if (!modes.some((report) => report.mode === mode)) {
          modes.push({
            mode,
            ...judgeMode([], cases.length * runsPerCase, limits),
            runs: [],
            tokens: 0,
          });
        }
      }
      return finish('failed', error.reason, null);
    }
    throw error;
  }
}

/** The auth step: a minimal completion. Throws ProbeAborted on a refused key or an outage. */
async function authStep(
  model: ReturnType<typeof probeModel>,
  callTimeoutMs: number,
  outer: AbortSignal | undefined,
): Promise<number> {
  try {
    const result = await generateText({
      model,
      prompt: AUTH_PROMPT,
      maxOutputTokens: AUTH_OUTPUT_TOKENS,
      maxRetries: 0,
      abortSignal: AbortSignal.any([
        AbortSignal.timeout(callTimeoutMs),
        ...(outer === undefined ? [] : [outer]),
      ]),
    });
    return (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0);
  } catch (error) {
    // The same classification as a probe call: a 401 or 403 is `auth_failed`, a 429 `rate_limited`.
    throw authAbort(error, outer);
  }
}
