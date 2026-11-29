import { describe, expect, it } from 'vitest';
import {
  acceptsBootstrapToken,
  canTransition,
  failureStartsPause,
  isSetupState,
  nextSetupStep,
  PAUSE_FAILURES,
  PAUSE_WINDOW_MS,
  SETUP_STATES,
  type TokenEvent,
  tokenLockout,
} from './setup.ts';

describe('setup state machine', () => {
  it('allows only the forward moves and the degraded round trip', () => {
    const allowed = SETUP_STATES.flatMap((from) =>
      SETUP_STATES.filter((to) => canTransition(from, to)).map((to) => `${from}->${to}`),
    );
    expect(allowed).toEqual([
      'uninitialized->bootstrapping',
      'bootstrapping->claimed',
      'claimed->ready',
      'ready->degraded',
      'degraded->ready',
    ]);
  });

  it('recognises the states and nothing else', () => {
    for (const state of SETUP_STATES) expect(isSetupState(state)).toBe(true);
    expect(isSetupState('claimed ')).toBe(false);
    expect(isSetupState(3)).toBe(false);
    expect(isSetupState(null)).toBe(false);
  });

  it('accepts the bootstrap token only before the claim', () => {
    expect(SETUP_STATES.filter(acceptsBootstrapToken)).toEqual(['uninitialized', 'bootstrapping']);
  });

  it('computes the next step on the server', () => {
    expect(nextSetupStep('uninitialized', { originSet: false })).toBe('bootstrap_token');
    expect(nextSetupStep('bootstrapping', { originSet: false })).toBe('origin');
    expect(nextSetupStep('bootstrapping', { originSet: true })).toBe('github_app');
    expect(nextSetupStep('bootstrapping', { originSet: true, appSet: false })).toBe('github_app');
    expect(nextSetupStep('bootstrapping', { originSet: true, appSet: true })).toBe('owner_claim');
    expect(nextSetupStep('bootstrapping', { originSet: false, appSet: true })).toBe('origin');
    expect(nextSetupStep('claimed', { originSet: true })).toBe('provider');
    // WP 1-16c: the installation, then the webhook self-test, then the provider.
    const claimed = { originSet: true, appSet: true };
    expect(nextSetupStep('claimed', { ...claimed, installationSet: false })).toBe('installation');
    expect(
      nextSetupStep('claimed', { ...claimed, installationSet: false, webhookVerified: true }),
    ).toBe('installation');
    expect(
      nextSetupStep('claimed', { ...claimed, installationSet: true, webhookVerified: false }),
    ).toBe('webhook');
    expect(
      nextSetupStep('claimed', { ...claimed, installationSet: true, webhookVerified: true }),
    ).toBe('provider');
    expect(nextSetupStep('ready', { originSet: true })).toBeNull();
    expect(nextSetupStep('degraded', { originSet: true })).toBeNull();
  });
});

describe('bootstrap token pause', () => {
  const minute = 60_000;
  const failed = (at: number): TokenEvent => ({ kind: 'failed', at });

  it('counts failures inside the window only', () => {
    const now = 100 * minute;
    const events = [failed(now - PAUSE_WINDOW_MS), failed(now - PAUSE_WINDOW_MS + 1), failed(now)];
    expect(tokenLockout(events, now)).toEqual({ pausedUntil: null, recentFailures: 2 });
  });

  it('ignores events from the future (a clock step)', () => {
    expect(tokenLockout([failed(10), { kind: 'paused', at: 10 }], 5)).toEqual({
      pausedUntil: null,
      recentFailures: 0,
    });
  });

  it('starts a pause on the fifth failure in the window', () => {
    expect(failureStartsPause(PAUSE_FAILURES - 2)).toBe(false);
    expect(failureStartsPause(PAUSE_FAILURES - 1)).toBe(true);
    expect(failureStartsPause(PAUSE_FAILURES)).toBe(true);
  });

  it('lifts the pause 15 minutes after the failure that started it', () => {
    const start = 50 * minute;
    const events: TokenEvent[] = [
      failed(start - 4 * minute),
      failed(start - 3 * minute),
      failed(start - 2 * minute),
      failed(start - minute),
      failed(start),
      { kind: 'paused', at: start },
    ];
    expect(tokenLockout(events, start + minute).pausedUntil).toBe(start + PAUSE_WINDOW_MS);
    expect(tokenLockout(events, start + PAUSE_WINDOW_MS - 1).pausedUntil).toBe(
      start + PAUSE_WINDOW_MS,
    );
    // Once lifted, the failures that caused it have left the window too.
    expect(tokenLockout(events, start + PAUSE_WINDOW_MS)).toEqual({
      pausedUntil: null,
      recentFailures: 0,
    });
  });

  it('uses the latest pause when there are two in the window', () => {
    const events: TokenEvent[] = [
      { kind: 'paused', at: 2 * minute },
      { kind: 'paused', at: minute },
    ];
    expect(tokenLockout(events, 3 * minute).pausedUntil).toBe(2 * minute + PAUSE_WINDOW_MS);
  });
});
