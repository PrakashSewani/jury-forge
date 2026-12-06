// Moving the origin after the GitHub App exists (ADR-0039, ADR-0021; WP 1-16d). Pure decisions:
// the cap on moves, how fresh a re-authentication must be, and the URLs the owner is shown.

import { isGithubLogin, OAUTH_CALLBACK_PATH, WEBHOOK_PATH } from './github-app.ts';

/** At most this many moves in `ORIGIN_MOVE_WINDOW_MS` (ADR-0021; first-run-setup criterion 18). */
export const ORIGIN_MOVE_LIMIT = 3;
export const ORIGIN_MOVE_WINDOW_MS = 60 * 60_000;

/**
 * A re-authentication counts for this long (owner decision 2026-12-06: a fresh OAuth round trip;
 * the 5-minute window is the default, recorded in first-run-setup).
 */
export const REAUTH_MAX_AGE_MS = 5 * 60_000;

export type MoveCapResult = { allowed: true } | { allowed: false; retryAt: number };

/**
 * Whether another move is allowed now, given when the earlier moves happened (epoch ms; any order).
 * Only moves inside the window count. When the cap is reached, `retryAt` is when the oldest move
 * of the window leaves it.
 */
export function originMoveCap(movedAt: readonly number[], now: number): MoveCapResult {
  const recent = movedAt.filter((at) => at > now - ORIGIN_MOVE_WINDOW_MS && at <= now);
  if (recent.length < ORIGIN_MOVE_LIMIT) return { allowed: true };
  const sorted = [...recent].sort((a, b) => a - b);
  // The move that frees a place is the one `LIMIT` places from the newest.
  const freeing = sorted[sorted.length - ORIGIN_MOVE_LIMIT] as number;
  return { allowed: false, retryAt: freeing + ORIGIN_MOVE_WINDOW_MS };
}

/** True when the session was re-authenticated no more than `REAUTH_MAX_AGE_MS` ago. */
export function reauthIsFresh(reauthenticatedAt: number | null, now: number): boolean {
  return (
    reauthenticatedAt !== null &&
    reauthenticatedAt <= now &&
    now - reauthenticatedAt <= REAUTH_MAX_AGE_MS
  );
}

/** The webhook URL GitHub is sent to for an origin (a canonical `https://<host>`). */
export function webhookUrl(origin: string): string {
  return `${origin}${WEBHOOK_PATH}`;
}

/** The OAuth callback URL the owner pastes into the App's settings on GitHub (ADR-0039 §3). */
export function callbackUrl(origin: string): string {
  return `${origin}${OAUTH_CALLBACK_PATH}`;
}

/**
 * GitHub's settings page for an App, where the owner replaces the callback URL. The App's
 * settings live under the owning account: the user's, or the organization's. The slug and login
 * are checked so they cannot change the path.
 */
export function appSettingsUrl(app: {
  slug: string;
  ownerLogin: string;
  ownerType: 'user' | 'organization';
}): string {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/.test(app.slug)) {
    throw new RangeError('not a GitHub App slug');
  }
  if (app.ownerType === 'user') return `https://github.com/settings/apps/${app.slug}`;
  if (!isGithubLogin(app.ownerLogin)) throw new RangeError('not a GitHub organization login');
  return `https://github.com/organizations/${app.ownerLogin}/settings/apps/${app.slug}`;
}
