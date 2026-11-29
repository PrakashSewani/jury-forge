// The setup state machine and the bootstrap-token pause (first-run-setup "State model" and
// Stage 1). Pure: the store keeps the rows, the caller passes the time.
//
// The pause (owner decision 2026-11-29): the failure that makes PAUSE_FAILURES failed attempts
// within PAUSE_WINDOW_MS starts a pause, and the pause lifts PAUSE_WINDOW_MS after that failure.
// While paused no token is compared, so no new failure can extend it.

export const SETUP_STATES = [
  'uninitialized',
  'bootstrapping',
  'claimed',
  'ready',
  'degraded',
] as const;
export type SetupState = (typeof SETUP_STATES)[number];

/** The only moves the server makes; every other one is `setup_step_out_of_order`. */
const TRANSITIONS: Readonly<Record<SetupState, readonly SetupState[]>> = {
  uninitialized: ['bootstrapping'],
  bootstrapping: ['claimed'],
  claimed: ['ready'],
  ready: ['degraded'],
  degraded: ['ready'],
};

export function isSetupState(value: unknown): value is SetupState {
  return typeof value === 'string' && (SETUP_STATES as readonly string[]).includes(value);
}

export function canTransition(from: SetupState, to: SetupState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** The states in which the bootstrap token is usable: before the owner claim. */
export function acceptsBootstrapToken(state: SetupState): boolean {
  return state === 'uninitialized' || state === 'bootstrapping';
}

/** What setup asks for next, computed by the server (invariant 3). Null once setup is done. */
export type SetupStep =
  | 'bootstrap_token'
  | 'origin'
  | 'github_app'
  | 'owner_claim'
  | 'installation'
  | 'webhook'
  | 'provider';

/**
 * The next step for the state and the facts known. After the claim, the installation and the
 * webhook self-test come before the provider (WP 1-16c); they gate `ready`, not the claim.
 */
export function nextSetupStep(
  state: SetupState,
  facts: {
    originSet: boolean;
    appSet?: boolean;
    installationSet?: boolean;
    webhookVerified?: boolean;
  },
): SetupStep | null {
  switch (state) {
    case 'uninitialized':
      return 'bootstrap_token';
    case 'bootstrapping':
      if (!facts.originSet) return 'origin';
      return facts.appSet === true ? 'owner_claim' : 'github_app';
    case 'claimed':
      if (facts.installationSet === false) return 'installation';
      if (facts.webhookVerified === false) return 'webhook';
      return 'provider';
    default:
      return null;
  }
}

export const BOOTSTRAP_TOKEN_TTL_MS = 24 * 60 * 60_000;
export const PAUSE_FAILURES = 5;
export const PAUSE_WINDOW_MS = 15 * 60_000;

/** A bootstrap-token event from the audit log: a failed attempt, or the start of a pause. */
export interface TokenEvent {
  kind: 'failed' | 'paused';
  at: number;
}

export interface TokenLockout {
  /** When the current pause lifts, or null when not paused. */
  pausedUntil: number | null;
  /** Failed attempts inside the window that ends now. */
  recentFailures: number;
}

export function tokenLockout(events: readonly TokenEvent[], now: number): TokenLockout {
  let pauseStart: number | null = null;
  let recentFailures = 0;
  for (const event of events) {
    if (event.at > now || now - event.at >= PAUSE_WINDOW_MS) continue;
    if (event.kind === 'paused') {
      pauseStart = pauseStart === null ? event.at : Math.max(pauseStart, event.at);
    } else {
      recentFailures += 1;
    }
  }
  return {
    pausedUntil: pauseStart === null ? null : pauseStart + PAUSE_WINDOW_MS,
    recentFailures,
  };
}

/** Whether one more failure, on top of `recentFailures`, starts a pause. */
export function failureStartsPause(recentFailures: number): boolean {
  return recentFailures + 1 >= PAUSE_FAILURES;
}
