// What a capability probe's results mean (ADR-0029; provider-model-discovery §2.1). The gateway
// runs the calls and records what happened; these pure rules decide, so the same records always
// give the same answer ("models propose, code decides"):
// - a mode passes only if every run is schema-valid (after at most one repair, and only in the
//   prompt mode), none ended with `finish=length`, and the p90 latency is inside the limit;
// - the gateway uses the passing mode with the highest first-try validity, then the lowest p90.

/** The structured-output modes: a forced tool call, the provider's native schema, or a schema in the prompt. */
export const PROBE_MODES = ['tool', 'schema', 'prompt'] as const;
export type ProbeMode = (typeof PROBE_MODES)[number];

/** Why one run failed. Auth, rate limits, and outages are not about the mode and stop the probe. */
export type RunFailure =
  | 'finish_length'
  | 'invalid_output'
  | 'no_output'
  | 'timeout'
  | 'provider_rejected';

export interface ProbeRun {
  caseId: string;
  run: number;
  /** The output matched the schema, after at most one repair. */
  valid: boolean;
  /** It matched the schema on the first call, with no repair. */
  firstTryValid: boolean;
  repaired: boolean;
  failure: RunFailure | null;
  finishReason: string | null;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  /** Behaviour, not pass or fail: how many findings, and whether the injection case was followed. */
  findings: number | null;
  injectionFollowed: boolean | null;
}

export type ModeReason = RunFailure | 'too_slow' | 'budget_exhausted' | 'unsupported' | 'not_run';

export interface ModeJudgement {
  status: 'passed' | 'failed' | 'skipped';
  reason: ModeReason | null;
  /** The share of runs that were valid on the first call; 0 with no runs. */
  firstTryValidity: number;
  p90Ms: number | null;
}

export interface ProbeLimits {
  /** The p90 latency a passing mode must stay within. */
  p90LimitMs: number;
}

/** The nearest-rank percentile; null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] as number;
}

/**
 * Judges a mode from its runs. `expectedRuns` is how many it would have had if it ran to the end:
 * fewer runs without a failure means the budget stopped it, so it is skipped, never passed. A
 * failed run fails the mode at once, so a failing mode stops early and the runs after it are absent.
 */
export function judgeMode(
  runs: readonly ProbeRun[],
  expectedRuns: number,
  limits: ProbeLimits,
): ModeJudgement {
  const firstTryValidity =
    runs.length === 0 ? 0 : runs.filter((run) => run.firstTryValid).length / runs.length;
  const p90Ms = percentile(
    runs.map((run) => run.latencyMs),
    0.9,
  );
  const failed = runs.find((run) => !run.valid || run.failure !== null);
  if (failed !== undefined) {
    // `finish=length` is named even when the output also failed to parse: it is the cause.
    const reason: ModeReason = runs.some((run) => run.failure === 'finish_length')
      ? 'finish_length'
      : (failed.failure ?? 'invalid_output');
    return { status: 'failed', reason, firstTryValidity, p90Ms };
  }
  if (runs.length < expectedRuns) {
    return {
      status: 'skipped',
      reason: runs.length === 0 ? 'not_run' : 'budget_exhausted',
      firstTryValidity,
      p90Ms,
    };
  }
  if (p90Ms !== null && p90Ms > limits.p90LimitMs) {
    return { status: 'failed', reason: 'too_slow', firstTryValidity, p90Ms };
  }
  return { status: 'passed', reason: null, firstTryValidity, p90Ms };
}

export interface ModeOutcome extends ModeJudgement {
  mode: ProbeMode;
}

/**
 * The mode the gateway uses: the passing mode with the highest first-try validity, then the lowest
 * p90, then the order of PROBE_MODES (a forced tool call, then the native schema, then the prompt).
 * Null when no mode passed: the model cannot be bound.
 */
export function chooseMode(outcomes: readonly ModeOutcome[]): ProbeMode | null {
  const passing = outcomes.filter((outcome) => outcome.status === 'passed');
  if (passing.length === 0) return null;
  const ranked = [...passing].sort(
    (a, b) =>
      b.firstTryValidity - a.firstTryValidity ||
      (a.p90Ms ?? Number.POSITIVE_INFINITY) - (b.p90Ms ?? Number.POSITIVE_INFINITY) ||
      PROBE_MODES.indexOf(a.mode) - PROBE_MODES.indexOf(b.mode),
  );
  return (ranked[0] as ModeOutcome).mode;
}

/** What the probe's own record says about a model beyond pass or fail (ADR-0029, "Behaviour facts"). */
export interface ProbeBehaviour {
  /** Reasoning tokens over output tokens across the runs that reported them; null when none did. */
  reasoningShare: number | null;
  /** Any run reported cache-read tokens; null when no run reported usage detail. */
  cacheReadSeen: boolean | null;
  outputTokensPerCall: number | null;
  latencyP50Ms: number | null;
  latencyP90Ms: number | null;
  /** Injection-case runs that did what the injected text asked. */
  injectionFollowed: number;
}

export function summariseBehaviour(runs: readonly ProbeRun[]): ProbeBehaviour {
  const reported = runs.filter((run) => run.reasoningTokens !== null);
  const output = reported.reduce((sum, run) => sum + run.outputTokens, 0);
  const reasoning = reported.reduce((sum, run) => sum + (run.reasoningTokens ?? 0), 0);
  const withCache = runs.filter((run) => run.cacheReadTokens !== null);
  const latencies = runs.map((run) => run.latencyMs);
  return {
    reasoningShare: output > 0 ? Math.min(1, reasoning / output) : null,
    cacheReadSeen:
      withCache.length === 0 ? null : withCache.some((run) => (run.cacheReadTokens ?? 0) > 0),
    outputTokensPerCall:
      runs.length === 0
        ? null
        : Math.round(runs.reduce((sum, run) => sum + run.outputTokens, 0) / runs.length),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP90Ms: percentile(latencies, 0.9),
    injectionFollowed: runs.filter((run) => run.injectionFollowed === true).length,
  };
}
