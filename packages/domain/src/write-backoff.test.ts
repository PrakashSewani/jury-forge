import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_BACKOFF_SECONDS,
  SECONDARY_BACKOFF_BASE_SECONDS,
  writeBackoffSeconds,
} from './write-backoff.ts';

describe('writeBackoffSeconds', () => {
  it('waits what GitHub said the first time, and at least a second', () => {
    expect(writeBackoffSeconds(30, 1)).toBe(30);
    expect(writeBackoffSeconds(0, 1)).toBe(1);
    expect(writeBackoffSeconds(2.2, 1)).toBe(3);
  });
  it('waits a minute with no Retry-After, and longer each time in a row', () => {
    expect([1, 2, 3, 4].map((n) => writeBackoffSeconds(null, n))).toEqual([
      SECONDARY_BACKOFF_BASE_SECONDS,
      120,
      240,
      480,
    ]);
  });
  it('is never longer than an hour', () => {
    expect(writeBackoffSeconds(null, 50)).toBe(MAX_BACKOFF_SECONDS);
    expect(writeBackoffSeconds(100_000, 1)).toBe(MAX_BACKOFF_SECONDS);
  });
  it('refuses nonsense', () => {
    expect(() => writeBackoffSeconds(null, 0)).toThrow(RangeError);
    expect(() => writeBackoffSeconds(-1, 1)).toThrow(RangeError);
    expect(() => writeBackoffSeconds(Number.NaN, 1)).toThrow(RangeError);
  });
  it('never undercuts GitHub, never shrinks on a repeat, and stays within the cap', () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: null }),
        fc.integer({ min: 1, max: 40 }),
        (told, n) => {
          const now = writeBackoffSeconds(told, n);
          const next = writeBackoffSeconds(told, n + 1);
          expect(now).toBeLessThanOrEqual(MAX_BACKOFF_SECONDS);
          expect(next).toBeGreaterThanOrEqual(now);
          if (told !== null)
            expect(now).toBeGreaterThanOrEqual(Math.min(Math.max(1, told), MAX_BACKOFF_SECONDS));
          else expect(now).toBeGreaterThanOrEqual(SECONDARY_BACKOFF_BASE_SECONDS);
        },
      ),
    );
  });
});
