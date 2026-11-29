import { describe, expect, it } from 'vitest';
import {
  APP_NAME_MAX,
  buildManifest,
  checkFrontHookConfig,
  diffAppSurface,
  isGithubLogin,
  manifestPostUrl,
  oauthAuthorizeUrl,
  REQUIRED_EVENTS,
  REQUIRED_PERMISSIONS,
  surfaceMatches,
} from './github-app.ts';

describe('the App surface', () => {
  it('matches exactly the pinned permissions and events', () => {
    const diff = diffAppSurface({ ...REQUIRED_PERMISSIONS }, [...REQUIRED_EVENTS].reverse());
    expect(surfaceMatches(diff)).toBe(true);
  });

  it('names what is missing, too weak, too strong, or extra', () => {
    const diff = diffAppSurface(
      {
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        pull_requests: 'read',
        administration: 'write',
      },
      ['pull_request', 'issue_comment', 'push'],
    );
    expect(diff).toEqual({
      missingPermissions: ['checks:write', 'pull_requests:write'],
      extraPermissions: ['administration:write', 'contents:write'],
      missingEvents: ['check_run', 'pull_request_review_comment'],
      extraEvents: ['push'],
    });
    expect(surfaceMatches(diff)).toBe(false);
    expect(surfaceMatches({ ...diff, missingPermissions: [], extraPermissions: [] })).toBe(false);
    expect(
      surfaceMatches({
        missingPermissions: [],
        extraPermissions: [],
        missingEvents: [],
        extraEvents: ['push'],
      }),
    ).toBe(false);
  });
});

describe('the manifest', () => {
  it('records the stored origin and the loopback redirect', () => {
    const manifest = buildManifest({
      origin: 'https://jury.example.com',
      redirectUrl: 'http://localhost:8080/setup/github/manifest/callback',
    });
    expect(manifest).toEqual({
      name: 'Jury Forge jury.example.com',
      url: 'https://jury.example.com',
      hook_attributes: { url: 'https://jury.example.com/api/webhooks/github', active: true },
      redirect_url: 'http://localhost:8080/setup/github/manifest/callback',
      callback_urls: ['https://jury.example.com/api/auth/github/callback'],
      public: false,
      request_oauth_on_install: false,
      default_permissions: REQUIRED_PERMISSIONS,
      default_events: [...REQUIRED_EVENTS],
    });
  });

  it('keeps the name within GitHub’s limit', () => {
    const { name } = buildManifest({
      origin: 'https://a-rather-long-review-host.example.com',
      redirectUrl: 'http://localhost:8080/x',
    });
    expect(name.length).toBeLessThanOrEqual(APP_NAME_MAX);
    expect(name.startsWith('Jury Forge ')).toBe(true);
  });

  it('posts to the user’s or an organization’s new-App page, and refuses a path-changing login', () => {
    expect(manifestPostUrl(null)).toBe('https://github.com/settings/apps/new');
    expect(manifestPostUrl('acme-corp')).toBe(
      'https://github.com/organizations/acme-corp/settings/apps/new',
    );
    expect(() => manifestPostUrl('../evil')).toThrow(RangeError);
  });

  it.each([
    ['acme', true],
    ['a', true],
    ['a-b-c', true],
    ['x'.repeat(39), true],
    ['x'.repeat(40), false],
    ['-acme', false],
    ['acme-', false],
    ['ac--me', false],
    ['ac/me', false],
    ['', false],
  ])('isGithubLogin(%s) is %s', (login, ok) => {
    expect(isGithubLogin(login)).toBe(ok);
  });
});

describe('the OAuth authorization URL', () => {
  it('uses the stored origin callback, the state, and an S256 challenge', () => {
    const url = new URL(
      oauthAuthorizeUrl({
        clientId: 'Iv23.x',
        origin: 'https://jury.example.com',
        state: 'st',
        codeChallenge: 'ch',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'Iv23.x',
      redirect_uri: 'https://jury.example.com/api/auth/github/callback',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      allow_signup: 'false',
    });
  });
});

describe('the front proof hook-config check (ADR-0036)', () => {
  const origin = 'https://jury.example.com';
  const url = `${origin}/api/webhooks/github`;

  it('passes with insecure_ssl 0 and the webhook URL on this origin', () => {
    expect(checkFrontHookConfig({ url, insecureSsl: '0' }, origin)).toEqual({ ok: true });
    expect(checkFrontHookConfig({ url, insecureSsl: ' 0 ' }, origin)).toEqual({ ok: true });
  });

  it.each([
    [{ url, insecureSsl: '1' }, 'insecure_ssl'],
    [{ url, insecureSsl: null }, 'insecure_ssl'],
    [{ url: null, insecureSsl: '0' }, 'url_missing'],
    [{ url: 'not a url', insecureSsl: '0' }, 'url_mismatch'],
    [{ url: 'https://other.example.com/api/webhooks/github', insecureSsl: '0' }, 'url_mismatch'],
    [{ url: `${origin}/elsewhere`, insecureSsl: '0' }, 'url_mismatch'],
    [{ url: `http://jury.example.com/api/webhooks/github`, insecureSsl: '0' }, 'url_mismatch'],
  ])('fails %j with %s', (config, reason) => {
    expect(checkFrontHookConfig(config, origin)).toEqual({ ok: false, reason });
  });
});
