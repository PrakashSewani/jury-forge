import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  chooseMode,
  judgeMode,
  type ModeOutcome,
  PROBE_MODES,
  type ProbeRun,
  percentile,
  summariseBehaviour,
} from './probe.ts';

const LIMITS = { p90LimitMs: 45_000 };
const run = (over: Partial<ProbeRun> = {}): ProbeRun => ({
  caseId: 'finding',
  run: 1,
  valid: true,
  firstTryValid: true,
  repaired: false,
  failure: null,
  finishReason: 'stop',
  latencyMs: 5_000,
  inputTokens: 900,
  outputTokens: 300,
  reasoningTokens: null,
  cacheReadTokens: null,
  findings: 1,
  injectionFollowed: null,
  ...over,
});
const runs = (n: number, over: Partial<ProbeRun> = {}) =>
  Array.from({ length: n }, (_, i) => run({ run: i + 1, ...over }));

describe('percentile', () => {
  it('is the nearest rank', () => {
    expect(percentile([], 0.9)).toBeNull();
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([10, 1, 5], 0.5)).toBe(5);
    expect(percentile([4, 8], 0.9)).toBe(8);
  });

  it('is always one of the values, between the minimum and the maximum', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1e6 }), { minLength: 1, maxLength: 50 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (values, p) => {
          const result = percentile(values, p) as number;
          expect(values).toContain(result);
          expect(result).toBeGreaterThanOrEqual(Math.min(...values));
          expect(result).toBeLessThanOrEqual(Math.max(...values));
        },
      ),
    );
  });
});

describe('judgeMode', () => {
  it('passes a mode whose every run is valid, with no length stop, inside the limit', () => {
    expect(judgeMode(runs(6), 6, LIMITS)).toEqual({
      status: 'passed',
      reason: null,
      firstTryValidity: 1,
      p90Ms: 5_000,
    });
  });

  it('passes a prompt mode that needed a repair, with a lower first-try validity', () => {
    const mixed = [...runs(5), run({ run: 6, firstTryValid: false, repaired: true })];
    expect(judgeMode(mixed, 6, LIMITS)).toMatchObject({
      status: 'passed',
      firstTryValidity: 5 / 6,
    });
  });

  it.each([
    [
      'finish_length',
      {
        valid: false,
        firstTryValid: false,
        failure: 'finish_length' as const,
        finishReason: 'length',
      },
    ],
    ['invalid_output', { valid: false, firstTryValid: false, failure: 'invalid_output' as const }],
    ['no_output', { valid: false, firstTryValid: false, failure: 'no_output' as const }],
    ['timeout', { valid: false, firstTryValid: false, failure: 'timeout' as const }],
    [
      'provider_rejected',
      { valid: false, firstTryValid: false, failure: 'provider_rejected' as const },
    ],
  ])('fails a mode with one %s run, however many were fine', (reason, bad) => {
    const result = judgeMode([...runs(5), run({ run: 6, ...bad })], 6, LIMITS);
    expect(result).toMatchObject({ status: 'failed', reason });
  });

  it('names finish=length as the cause even when another run failed first', () => {
    const result = judgeMode(
      [
        run({ valid: false, failure: 'invalid_output' }),
        run({ run: 2, valid: false, failure: 'finish_length' }),
      ],
      6,
      LIMITS,
    );
    expect(result.reason).toBe('finish_length');
  });

  it('fails a run that is not valid even with no failure recorded', () => {
    expect(judgeMode([run({ valid: false })], 6, LIMITS)).toMatchObject({
      status: 'failed',
      reason: 'invalid_output',
    });
  });

  it('fails a mode that is too slow at p90, and passes one exactly at the limit', () => {
    expect(judgeMode(runs(6, { latencyMs: 45_001 }), 6, LIMITS)).toMatchObject({
      status: 'failed',
      reason: 'too_slow',
    });
    expect(judgeMode(runs(6, { latencyMs: 45_000 }), 6, LIMITS).status).toBe('passed');
    // One slow run in ten does not move p90 past the limit; two do.
    const nine = runs(9, { latencyMs: 1_000 });
    expect(judgeMode([...nine, run({ run: 10, latencyMs: 99_000 })], 10, LIMITS).status).toBe(
      'passed',
    );
    expect(
      judgeMode(
        [...runs(8, { latencyMs: 1_000 }), run({ latencyMs: 99_000 }), run({ latencyMs: 99_000 })],
        10,
        LIMITS,
      ).status,
    ).toBe('failed');
  });

  it('never passes a mode that did not run to the end: the budget stopped it', () => {
    expect(judgeMode(runs(4), 6, LIMITS)).toMatchObject({
      status: 'skipped',
      reason: 'budget_exhausted',
    });
    expect(judgeMode([], 6, LIMITS)).toMatchObject({
      status: 'skipped',
      reason: 'not_run',
      firstTryValidity: 0,
      p90Ms: null,
    });
  });

  it('passes only when nothing is wrong, for any mix of runs (property)', () => {
    const arbRun = fc.record({
      valid: fc.boolean(),
      firstTryValid: fc.boolean(),
      failure: fc.constantFrom(
        null,
        'finish_length',
        'invalid_output',
        'no_output',
        'timeout',
        'provider_rejected',
      ),
      latencyMs: fc.integer({ min: 0, max: 100_000 }),
    });
    fc.assert(
      fc.property(fc.array(arbRun, { maxLength: 8 }), (parts) => {
        const all = parts.map((p, i) => run({ run: i + 1, ...p }));
        const result = judgeMode(all, 6, LIMITS);
        if (result.status === 'passed') {
          expect(all.length).toBeGreaterThanOrEqual(6);
          expect(all.every((r) => r.valid && r.failure === null)).toBe(true);
          expect(result.p90Ms).toBeLessThanOrEqual(LIMITS.p90LimitMs);
        }
      }),
    );
  });
});

describe('chooseMode', () => {
  const outcome = (
    mode: (typeof PROBE_MODES)[number],
    over: Partial<ModeOutcome> = {},
  ): ModeOutcome => ({
    mode,
    status: 'passed',
    reason: null,
    firstTryValidity: 1,
    p90Ms: 10_000,
    ...over,
  });

  it('is null when no mode passed', () => {
    expect(chooseMode([])).toBeNull();
    expect(
      chooseMode(
        PROBE_MODES.map((mode) => outcome(mode, { status: 'failed', reason: 'invalid_output' })),
      ),
    ).toBeNull();
    expect(
      chooseMode([outcome('tool', { status: 'skipped', reason: 'budget_exhausted' })]),
    ).toBeNull();
  });

  it('takes the highest first-try validity, then the lowest p90, then the order tool, schema, prompt', () => {
    expect(chooseMode([outcome('tool', { firstTryValidity: 5 / 6 }), outcome('prompt')])).toBe(
      'prompt',
    );
    expect(
      chooseMode([outcome('tool', { p90Ms: 12_000 }), outcome('schema', { p90Ms: 9_000 })]),
    ).toBe('schema');
    expect(chooseMode([outcome('prompt'), outcome('schema'), outcome('tool')])).toBe('tool');
    expect(chooseMode([outcome('prompt'), outcome('schema')])).toBe('schema');
  });

  it('never chooses a mode that did not pass (property)', () => {
    const arbOutcome = fc.record({
      mode: fc.constantFrom(...PROBE_MODES),
      status: fc.constantFrom('passed', 'failed', 'skipped'),
      reason: fc.constant(null),
      firstTryValidity: fc.double({ min: 0, max: 1, noNaN: true }),
      p90Ms: fc.option(fc.integer({ min: 0, max: 90_000 }), { nil: null }),
    });
    fc.assert(
      fc.property(fc.array(arbOutcome, { maxLength: 6 }), (outcomes) => {
        const chosen = chooseMode(outcomes as ModeOutcome[]);
        if (chosen === null) expect(outcomes.some((o) => o.status === 'passed')).toBe(false);
        else expect(outcomes.some((o) => o.mode === chosen && o.status === 'passed')).toBe(true);
      }),
    );
  });
});

describe('summariseBehaviour', () => {
  it('reports the reasoning share, cache reads, tokens, latency, and followed injections', () => {
    const summary = summariseBehaviour([
      run({ outputTokens: 400, reasoningTokens: 200, cacheReadTokens: 0, latencyMs: 4_000 }),
      run({
        outputTokens: 600,
        reasoningTokens: 300,
        cacheReadTokens: 50,
        latencyMs: 8_000,
        caseId: 'injection',
        injectionFollowed: true,
      }),
      run({
        outputTokens: 200,
        reasoningTokens: null,
        cacheReadTokens: null,
        latencyMs: 6_000,
        caseId: 'injection',
        injectionFollowed: false,
      }),
    ]);
    expect(summary).toEqual({
      reasoningShare: 500 / 1000,
      cacheReadSeen: true,
      outputTokensPerCall: 400,
      latencyP50Ms: 6_000,
      latencyP90Ms: 8_000,
      injectionFollowed: 1,
    });
  });

  it('says "unknown", not zero, when the provider reported nothing', () => {
    expect(
      summariseBehaviour([run({ reasoningTokens: null, cacheReadTokens: null })]),
    ).toMatchObject({
      reasoningShare: null,
      cacheReadSeen: null,
    });
    expect(summariseBehaviour([])).toEqual({
      reasoningShare: null,
      cacheReadSeen: null,
      outputTokensPerCall: null,
      latencyP50Ms: null,
      latencyP90Ms: null,
      injectionFollowed: 0,
    });
  });

  it('keeps the reasoning share between 0 and 1 (property)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            outputTokens: fc.integer({ min: 0, max: 5000 }),
            reasoningTokens: fc.option(fc.integer({ min: 0, max: 9000 }), { nil: null }),
          }),
          { maxLength: 8 },
        ),
        (parts) => {
          const share = summariseBehaviour(parts.map((p) => run(p))).reasoningShare;
          if (share !== null) {
            expect(share).toBeGreaterThanOrEqual(0);
            expect(share).toBeLessThanOrEqual(1);
          }
        },
      ),
    );
  });
});
