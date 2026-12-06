import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  inputTokenCap,
  MAX_INPUT_TOKENS_PER_CALL,
  MAX_OUTPUT_TOKENS_PER_CALL,
  outputTokenCap,
  UNKNOWN_CONTEXT_INPUT_CAP,
} from './model-caps.ts';

describe('inputTokenCap', () => {
  it.each([
    [200_000, 100_000],
    [1_000_000, 100_000],
    [128_000, 89_600],
    [32_000, 22_400],
    [8_000, 5_600],
    [142_858, 100_000],
    [142_857, 99_999],
  ])('a %i-token window allows %i', (window, cap) => {
    expect(inputTokenCap(window)).toBe(cap);
  });

  it('is conservative when the window is unknown or nonsense', () => {
    for (const bad of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(inputTokenCap(bad)).toBe(UNKNOWN_CONTEXT_INPUT_CAP);
    }
  });

  it('never exceeds 70 % of the window or the hard cap (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000_000 }), (window) => {
        const cap = inputTokenCap(window);
        expect(cap).toBeLessThanOrEqual(MAX_INPUT_TOKENS_PER_CALL);
        expect(cap).toBeLessThanOrEqual(window * 0.7);
        expect(cap).toBeGreaterThanOrEqual(0);
      }),
    );
  });
});

describe('outputTokenCap', () => {
  it('is the request, clamped to 1..4000, and 4000 when none is asked', () => {
    expect(outputTokenCap(undefined)).toBe(MAX_OUTPUT_TOKENS_PER_CALL);
    expect(outputTokenCap(500)).toBe(500);
    expect(outputTokenCap(4_000)).toBe(4_000);
    expect(outputTokenCap(9_999)).toBe(4_000);
    expect(outputTokenCap(0)).toBe(1);
    expect(outputTokenCap(-3)).toBe(1);
    expect(outputTokenCap(12.9)).toBe(12);
    expect(outputTokenCap(Number.NaN)).toBe(4_000);
  });
});
