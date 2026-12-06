import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  appSettingsUrl,
  callbackUrl,
  ORIGIN_MOVE_LIMIT,
  ORIGIN_MOVE_WINDOW_MS,
  originMoveCap,
  REAUTH_MAX_AGE_MS,
  reauthIsFresh,
  webhookUrl,
} from './origin-move.ts';

const NOW = 10 * ORIGIN_MOVE_WINDOW_MS;
const MINUTE = 60_000;

describe('the cap on origin moves', () => {
  it('allows the first moves and refuses the fourth in an hour', () => {
    expect(originMoveCap([], NOW)).toEqual({ allowed: true });
    expect(originMoveCap([NOW - 50 * MINUTE, NOW - 40 * MINUTE], NOW)).toEqual({ allowed: true });
    const three = [NOW - 50 * MINUTE, NOW - 40 * MINUTE, NOW - 10 * MINUTE];
    expect(originMoveCap(three, NOW)).toEqual({
      allowed: false,
      retryAt: NOW - 50 * MINUTE + ORIGIN_MOVE_WINDOW_MS,
    });
  });

  it('counts only the window: a move exactly one hour old no longer counts', () => {
    const edge = [NOW - ORIGIN_MOVE_WINDOW_MS, NOW - 2 * MINUTE, NOW - MINUTE];
    expect(originMoveCap(edge, NOW)).toEqual({ allowed: true });
    const inside = [NOW - ORIGIN_MOVE_WINDOW_MS + 1, NOW - 2 * MINUTE, NOW - MINUTE];
    expect(originMoveCap(inside, NOW).allowed).toBe(false);
  });

  it('ignores moves from the future (a skewed clock never blocks)', () => {
    expect(originMoveCap([NOW + MINUTE, NOW + 2 * MINUTE, NOW + 3 * MINUTE], NOW)).toEqual({
      allowed: true,
    });
  });

  it('says when a place frees up, whatever order the moves arrive in', () => {
    const times = [NOW - 5 * MINUTE, NOW - 55 * MINUTE, NOW - 30 * MINUTE, NOW - 58 * MINUTE];
    // Four moves in the window: the cap is reached, and the place that frees first is the one
    // that leaves the window first once only three remain: the second oldest (55 minutes ago).
    expect(originMoveCap(times, NOW)).toEqual({
      allowed: false,
      retryAt: NOW - 55 * MINUTE + ORIGIN_MOVE_WINDOW_MS,
    });
  });

  it('property: at the retry time a move is allowed, and one tick earlier it is not', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: ORIGIN_MOVE_WINDOW_MS - 1 }), {
          minLength: ORIGIN_MOVE_LIMIT,
          maxLength: 8,
        }),
        (ages) => {
          const moves = ages.map((age) => NOW - age);
          const result = originMoveCap(moves, NOW);
          if (result.allowed) return false;
          return (
            originMoveCap(moves, result.retryAt).allowed === true &&
            originMoveCap(moves, result.retryAt - 1).allowed === false
          );
        },
      ),
    );
  });
});

describe('re-authentication freshness', () => {
  it('needs a stamp, not in the future, no older than the window', () => {
    expect(reauthIsFresh(null, NOW)).toBe(false);
    expect(reauthIsFresh(NOW, NOW)).toBe(true);
    expect(reauthIsFresh(NOW - REAUTH_MAX_AGE_MS, NOW)).toBe(true);
    expect(reauthIsFresh(NOW - REAUTH_MAX_AGE_MS - 1, NOW)).toBe(false);
    expect(reauthIsFresh(NOW + 1, NOW)).toBe(false);
  });
});

describe('the URLs of a move', () => {
  it('builds the webhook and callback URLs from the origin', () => {
    expect(webhookUrl('https://review.example.com')).toBe(
      'https://review.example.com/api/webhooks/github',
    );
    expect(callbackUrl('https://review.example.com')).toBe(
      'https://review.example.com/api/auth/github/callback',
    );
  });

  it("points at the owner's settings page for the App", () => {
    expect(appSettingsUrl({ slug: 'jury-forge-x', ownerLogin: 'octo', ownerType: 'user' })).toBe(
      'https://github.com/settings/apps/jury-forge-x',
    );
    expect(
      appSettingsUrl({ slug: 'jury-forge-x', ownerLogin: 'acme-inc', ownerType: 'organization' }),
    ).toBe('https://github.com/organizations/acme-inc/settings/apps/jury-forge-x');
  });

  it('refuses a slug or organization that could change the path', () => {
    expect(() =>
      appSettingsUrl({ slug: '../evil', ownerLogin: 'octo', ownerType: 'user' }),
    ).toThrow(RangeError);
    expect(() =>
      appSettingsUrl({ slug: 'ok', ownerLogin: 'acme/../x', ownerType: 'organization' }),
    ).toThrow(RangeError);
  });
});
