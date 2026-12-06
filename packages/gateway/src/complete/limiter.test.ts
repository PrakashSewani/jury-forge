import { describe, expect, it } from 'vitest';
import { ProviderLimiter, QueueTimeoutError } from './limiter.ts';

/** A clock where sleeping moves time on at once, so pacing is tested without waiting. */
function virtual() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    get time() {
      return t;
    },
  };
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the request bucket', () => {
  it('lets a burst through at once, then paces calls at the rate', async () => {
    const clock = virtual();
    const limiter = new ProviderLimiter({
      requestsPerMinute: 60,
      burst: 2,
      maxConcurrent: 99,
      ...clock,
    });
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const release = await limiter.acquire('p');
      times.push(clock.now());
      release();
    }
    // Two at once, then one a second (60 a minute).
    expect(times.slice(0, 2)).toEqual([0, 0]);
    expect(times[2]).toBeGreaterThanOrEqual(1000);
    expect(times[3] as number).toBeGreaterThanOrEqual(2000);
    expect(times[4] as number).toBeGreaterThanOrEqual(3000);
    expect(times[4] as number).toBeLessThan(3200);
  });

  it('keeps each provider’s bucket to itself', async () => {
    const clock = virtual();
    const limiter = new ProviderLimiter({
      requestsPerMinute: 60,
      burst: 1,
      maxConcurrent: 99,
      ...clock,
    });
    (await limiter.acquire('a'))();
    (await limiter.acquire('b'))();
    expect(clock.time).toBe(0);
    (await limiter.acquire('a'))();
    expect(clock.time).toBeGreaterThanOrEqual(1000);
  });

  it('gives up after its patience, with a named error', async () => {
    const clock = virtual();
    const limiter = new ProviderLimiter({
      requestsPerMinute: 1,
      burst: 1,
      maxConcurrent: 99,
      maxWaitMs: 5_000,
      ...clock,
    });
    (await limiter.acquire('p'))();
    await expect(limiter.acquire('p')).rejects.toBeInstanceOf(QueueTimeoutError);
    expect(clock.time).toBeLessThanOrEqual(5_000);
  });
});

describe('the ceiling on calls in flight', () => {
  it('holds a call until one finishes, then lets it go at once', async () => {
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6000,
      burst: 100,
      maxConcurrent: 2,
      maxWaitMs: 2_000,
    });
    const a = await limiter.acquire('p');
    await limiter.acquire('p');
    expect(limiter.inFlight('p')).toBe(2);
    let third = false;
    const waiting = limiter.acquire('p').then((release) => {
      third = true;
      return release;
    });
    await delay(60);
    expect(third).toBe(false);
    a();
    const release = await waiting;
    expect(third).toBe(true);
    expect(limiter.inFlight('p')).toBe(2);
    release();
    expect(limiter.inFlight('p')).toBe(1);
  });

  it('times out when nothing is given back', async () => {
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6000,
      burst: 100,
      maxConcurrent: 1,
      maxWaitMs: 80,
    });
    await limiter.acquire('p');
    await expect(limiter.acquire('p')).rejects.toBeInstanceOf(QueueTimeoutError);
  });

  it('stops waiting when the caller cancels', async () => {
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6000,
      burst: 100,
      maxConcurrent: 1,
      maxWaitMs: 5_000,
    });
    await limiter.acquire('p');
    const controller = new AbortController();
    const waiting = limiter.acquire('p', controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(waiting).rejects.toThrow();
    expect(limiter.inFlight('p')).toBe(1);
  });

  it('counts a release once, however often it is called', async () => {
    const limiter = new ProviderLimiter({ requestsPerMinute: 6000, burst: 100, maxConcurrent: 2 });
    const release = await limiter.acquire('p');
    await limiter.acquire('p');
    release();
    release();
    release();
    expect(limiter.inFlight('p')).toBe(1);
  });

  it('never has more in flight than the ceiling, under load', async () => {
    const limiter = new ProviderLimiter({
      requestsPerMinute: 60_000,
      burst: 1000,
      maxConcurrent: 3,
      maxWaitMs: 5_000,
    });
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const release = await limiter.acquire('p');
        peak = Math.max(peak, limiter.inFlight('p'));
        await delay(5);
        release();
      }),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(limiter.inFlight('p')).toBe(0);
  });
});

describe('its options', () => {
  it.each([
    [{ requestsPerMinute: 0 }],
    [{ requestsPerMinute: -1 }],
    [{ burst: 0 }],
    [{ burst: 1.5 }],
    [{ maxConcurrent: 0 }],
  ])('refuse %j', (options) => {
    expect(() => new ProviderLimiter(options)).toThrow(RangeError);
  });
});
