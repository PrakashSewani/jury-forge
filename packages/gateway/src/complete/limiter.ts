// The per-provider limit on model calls (technical-approach §3.4, "Per-provider token bucket"; the
// gateway rules): a token bucket of requests and a ceiling on calls in flight, for each provider.
// A call waits for both, in order, and gives up with `queue_timeout` after `maxWaitMs`, so a busy
// provider slows a review instead of failing it at once. The numbers are the operator's to tune later
// (Q-055). The clock and the sleep are injected so the limits are tested without real time.

import { createTokenBucket, type TokenBucket, takeToken } from '@jury-forge/domain';

export interface LimiterOptions {
  /** Requests a provider may be sent each minute, on average. */
  requestsPerMinute?: number;
  /** How many may go at once after a quiet spell. */
  burst?: number;
  /** Calls in flight at one time. */
  maxConcurrent?: number;
  /** The longest a call waits for its turn. */
  maxWaitMs?: number;
  now?: () => number;
  /** Resolves after `ms`, or rejects when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_REQUESTS_PER_MINUTE = 60;
export const DEFAULT_BURST = 10;
export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_WAIT_MS = 60_000;

/** Thrown when a call waited its whole `maxWaitMs`. */
export class QueueTimeoutError extends Error {
  override name = 'QueueTimeoutError';
}

interface ProviderState {
  bucket: TokenBucket;
  active: number;
  /** Woken when a call finishes, so a waiter re-checks at once instead of at its next poll. */
  waiters: Set<() => void>;
}

export class ProviderLimiter {
  readonly #burst: number;
  readonly #periodMs: number;
  readonly #maxConcurrent: number;
  readonly #maxWaitMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #providers = new Map<string, ProviderState>();

  constructor(options: LimiterOptions = {}) {
    const perMinute = options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE;
    this.#burst = options.burst ?? DEFAULT_BURST;
    if (!(perMinute > 0) || !Number.isInteger(this.#burst) || this.#burst < 1) {
      throw new RangeError(
        'requestsPerMinute must be positive and burst a whole number of at least 1.',
      );
    }
    // A full bucket of `burst` refills in `burst / perMinute` minutes.
    this.#periodMs = (this.#burst / perMinute) * 60_000;
    this.#maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.#maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    if (!Number.isInteger(this.#maxConcurrent) || this.#maxConcurrent < 1) {
      throw new RangeError('maxConcurrent is a whole number of at least 1.');
    }
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  /** Waits for this provider's turn and returns the function that gives it back. */
  async acquire(providerId: string, signal?: AbortSignal): Promise<() => void> {
    const state = this.#state(providerId);
    const deadline = this.#now() + this.#maxWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      let waitMs: number;
      if (state.active < this.#maxConcurrent) {
        const taken = takeToken(state.bucket, this.#now());
        state.bucket = taken.bucket;
        if (taken.taken) {
          state.active += 1;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            state.active -= 1;
            for (const wake of [...state.waiters]) wake();
          };
        }
        waitMs = Math.ceil(((1 - taken.bucket.tokens) * this.#periodMs) / this.#burst);
      } else {
        // Every slot is busy: wait for one to be given back, but not past the deadline.
        waitMs = this.#maxWaitMs;
      }
      const left = deadline - this.#now();
      if (left <= 0)
        throw new QueueTimeoutError(
          `No turn with provider ${providerId} within ${this.#maxWaitMs} ms.`,
        );
      await this.#wait(state, Math.min(Math.max(1, waitMs), left), signal);
    }
  }

  /** How many calls are in flight for a provider, for tests and metrics. */
  inFlight(providerId: string): number {
    return this.#providers.get(providerId)?.active ?? 0;
  }

  #state(providerId: string): ProviderState {
    let state = this.#providers.get(providerId);
    if (state === undefined) {
      state = {
        bucket: createTokenBucket(this.#burst, this.#periodMs, this.#now()),
        active: 0,
        waiters: new Set(),
      };
      this.#providers.set(providerId, state);
    }
    return state;
  }

  async #wait(state: ProviderState, ms: number, signal: AbortSignal | undefined): Promise<void> {
    let wake: () => void = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
      state.waiters.add(resolve);
    });
    const stop = new AbortController();
    const abort = signal === undefined ? stop.signal : AbortSignal.any([stop.signal, signal]);
    try {
      await Promise.race([this.#sleep(ms, abort), woken]);
    } finally {
      state.waiters.delete(wake);
      stop.abort();
    }
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
