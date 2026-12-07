import pino from 'pino';
import { describe, expect, it } from 'vitest';
import {
  type AppComponents,
  buildAppServer,
  buildSetupServer,
  isLoopbackHost,
  type OriginPort,
  SETUP_BODY_LIMIT,
  type SetupPort,
} from './http.ts';
import type { AskDecision, OriginReadiness, OriginState } from './origin-service.ts';
import { SetupProblem } from './setup-service.ts';

const logger = pino({ level: 'silent' });
const allOk: AppComponents = { database: 'ok', migrations: 'ok', queue: 'ok', master_key: 'ok' };
const ORIGIN = { url: 'https://review.example.com', host: 'review.example.com' };

function fakeOrigin(
  overrides: Partial<{
    state: OriginState | Error;
    readiness: OriginReadiness | Error;
    ask: AskDecision | Error;
  }> = {},
): OriginPort & { asked: string[] } {
  const asked: string[] = [];
  const settle = async <T>(value: T | Error): Promise<T> => {
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    asked,
    current: () => settle(overrides.state ?? { origin: ORIGIN, frozen: false, tlsMode: 'caddy' }),
    ask: (domain) => {
      asked.push(domain);
      return settle(overrides.ask ?? 'allow');
    },
    readiness: () =>
      settle(
        overrides.readiness ?? {
          state: 'tls_issued',
          frozen: false,
          tls_mode: 'caddy',
          issuer: 'Test CA',
          valid_to: 'Jan 1 00:00:00 2100 GMT',
        },
      ),
  };
}

function server(origin: OriginPort = fakeOrigin(), readiness = async () => allOk) {
  return buildAppServer({ logger, readiness, origin });
}

describe('app server: health', () => {
  it('answers /healthz on any Host without checking anything', async () => {
    let checked = 0;
    const app = server(fakeOrigin({ state: new Error('db down') }), async () => {
      checked += 1;
      return allOk;
    });
    const response = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { host: 'app:3000' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(checked).toBe(0);
    await app.close();
  });

  it('answers /readyz with 200, the components, and the origin state', async () => {
    const app = server();
    const response = await app.inject({
      method: 'GET',
      url: '/readyz',
      headers: { host: '127.0.0.1:3000' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'ready',
      components: allOk,
      origin: {
        state: 'tls_issued',
        frozen: false,
        tls_mode: 'caddy',
        issuer: 'Test CA',
        valid_to: 'Jan 1 00:00:00 2100 GMT',
      },
    });
    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('stays 200 before an origin exists: the origin state is reported, not enforced', async () => {
    const app = server(
      fakeOrigin({ readiness: { state: 'origin_unset', frozen: false, tls_mode: 'caddy' } }),
    );
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json().origin).toEqual({
      state: 'origin_unset',
      frozen: false,
      tls_mode: 'caddy',
    });
    await app.close();
  });

  it.each<AppComponents>([
    { database: 'error', migrations: 'error', queue: 'error', master_key: 'error' },
    { database: 'ok', migrations: 'pending', queue: 'ok', master_key: 'ok' },
    { database: 'ok', migrations: 'ok', queue: 'pending', master_key: 'ok' },
    { database: 'ok', migrations: 'ok', queue: 'ok', master_key: 'error' },
    { database: 'ok', migrations: 'ok', queue: 'ok', master_key: 'pending' },
  ])('answers /readyz with 503 for %j', async (components) => {
    const app = server(fakeOrigin(), async () => components);
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'not_ready', components });
    await app.close();
  });

  it('reports the setup state and a token pause in /readyz without failing it', async () => {
    const paused = { state: 'uninitialized' as const, token_paused_until: '2026-11-29T00:15:00Z' };
    const ok = buildAppServer({
      logger,
      readiness: async () => allOk,
      origin: fakeOrigin(),
      setup: async () => paused,
    });
    const response = await ok.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json().setup).toEqual(paused);
    await ok.close();

    const failing = buildAppServer({
      logger,
      readiness: async () => allOk,
      origin: fakeOrigin(),
      setup: async () => {
        throw new Error('secret detail');
      },
    });
    const broken = await failing.inject({ method: 'GET', url: '/readyz' });
    expect(broken.statusCode).toBe(200);
    expect(broken.json().setup).toEqual({ state: 'error' });
    expect(broken.body).not.toContain('secret detail');
    await failing.close();
  });

  it('answers /readyz with 503 when the origin setting cannot be read, without the error text', async () => {
    const app = server(fakeOrigin({ readiness: new Error('secret detail') }));
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json().origin).toEqual({ state: 'error' });
    expect(response.body).not.toContain('secret detail');
    await app.close();
  });
});

describe('app server: internal routes refuse proxied requests', () => {
  it.each([
    ['x-forwarded-for', '203.0.113.9'],
    ['x-forwarded-host', 'review.example.com'],
    ['x-forwarded-proto', 'https'],
    ['forwarded', 'for=203.0.113.9'],
    ['via', '1.1 caddy'],
  ])('404 for %s on every internal route', async (header, value) => {
    const origin = fakeOrigin();
    const app = server(origin);
    for (const url of [
      '/healthz',
      '/readyz',
      '/api/internal/tls/allow?domain=review.example.com',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { host: 'review.example.com', [header]: value },
      });
      expect(response.statusCode, url).toBe(404);
    }
    expect(origin.asked).toEqual([]);
    await app.close();
  });
});

describe('app server: the TLS ask', () => {
  it.each<[AskDecision, number]>([
    ['allow', 200],
    ['other_name', 403],
    ['not_configured', 403],
    ['front_mode', 403],
    ['rate_limited', 429],
  ])('maps %s to %i', async (decision, status) => {
    const origin = fakeOrigin({ ask: decision });
    const app = server(origin);
    const response = await app.inject({
      method: 'GET',
      url: '/api/internal/tls/allow?domain=Review.Example.com',
      headers: { host: 'app:3000' },
    });
    expect(response.statusCode).toBe(status);
    expect(response.json().allow).toBe(decision === 'allow');
    expect(origin.asked).toEqual(['Review.Example.com']);
    await app.close();
  });

  it('needs a domain and refuses when the setting cannot be read', async () => {
    const app = server(fakeOrigin({ ask: new Error('db down') }));
    expect((await app.inject({ method: 'GET', url: '/api/internal/tls/allow' })).statusCode).toBe(
      400,
    );
    expect(
      (await app.inject({ method: 'GET', url: '/api/internal/tls/allow?domain=' })).statusCode,
    ).toBe(400);
    const failed = await app.inject({
      method: 'GET',
      url: '/api/internal/tls/allow?domain=a.example',
    });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ allow: false, reason: 'unavailable' });
    await app.close();
  });
});

describe('app server: Host pinning (ADR-0021)', () => {
  it('passes the configured host, with or without :443 and a trailing dot', async () => {
    const app = server();
    for (const host of ['review.example.com', 'Review.Example.com:443', 'review.example.com.']) {
      // Nothing public is served yet, so a pinned request reaches the 404 handler.
      const response = await app.inject({ method: 'GET', url: '/', headers: { host } });
      expect(response.statusCode, host).toBe(404);
    }
    await app.close();
  });

  it.each(['evil.example.com', 'review.example.com:8443', 'app:3000', '127.0.0.1', ''])(
    '421 for Host %j',
    async (host) => {
      const app = server();
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/anything',
        headers: { host },
      });
      expect(response.statusCode).toBe(421);
      expect(response.json()).toEqual({ error: 'misdirected_request' });
      await app.close();
    },
  );

  it('ignores X-Forwarded-Host when pinning', async () => {
    const app = server();
    const response = await app.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'evil.example.com', 'x-forwarded-host': 'review.example.com' },
    });
    expect(response.statusCode).toBe(421);
    await app.close();
  });

  it('503 origin_unset before an origin exists, and 503 when it cannot be read', async () => {
    const unset = server(fakeOrigin({ state: { origin: null, frozen: false, tlsMode: 'caddy' } }));
    const response = await unset.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'review.example.com' },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'origin_unset' });
    await unset.close();

    const broken = server(fakeOrigin({ state: new Error('secret detail') }));
    const failed = await broken.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'review.example.com' },
    });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: 'unavailable' });
    await broken.close();
  });

  it('does not let an encoded path reach an internal route without the internal checks', async () => {
    const origin = fakeOrigin();
    const app = server(origin);
    for (const url of [
      '/api/%69nternal/tls/allow?domain=x',
      '/API/internal/tls/allow?domain=x',
      '//readyz',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { host: 'review.example.com', 'x-forwarded-for': '203.0.113.9' },
      });
      expect(response.statusCode, url).toBe(404);
    }
    expect(origin.asked).toEqual([]);
    await app.close();
  });
});

const HANDOFF = {
  post_url: 'https://github.com/settings/apps/new?state=s"><script>',
  manifest: {
    name: 'Jury Forge <b>x</b>',
    hook_attributes: { url: 'https://jury.example.com/api/webhooks/github', active: true },
  },
  expires_at: '2026-11-29T10:00:00.000Z',
};
const CREATED = {
  app: { slug: 'jury-forge-x', html_url: 'https://github.com/apps/jury-forge-x' },
  install_url: 'https://github.com/apps/jury-forge-x/installations/new',
};

describe('setup server', () => {
  type Call = { route: string; body: unknown; ip: string };
  function fakeSetup(failure?: Error): SetupPort & { calls: Call[] } {
    const calls: Call[] = [];
    const answer = async <T>(route: string, body: unknown, ip: string, value: T): Promise<T> => {
      calls.push({ route, body, ip });
      if (failure !== undefined) throw failure;
      return value;
    };
    return {
      calls,
      status: () => answer('status', undefined, '', { state: 'uninitialized' } as never),
      activate: (body, context) =>
        answer('token', body, context.ip, { state: 'bootstrapping', next_step: 'origin' } as never),
      setOrigin: (body, context) => answer('origin', body, context.ip, { changed: true } as never),
      startManifest: (body, context) =>
        answer('manifest', { body, setupHost: context.setupHost }, context.ip, HANDOFF as never),
      completeManifest: (query, context) => answer('callback', query, context.ip, CREATED as never),
      enterApp: (body, context) => answer('app', body, context.ip, CREATED as never),
      startClaim: (body, context) =>
        answer('claim', body, context.ip, {
          authorize_url: 'https://github.com/login/oauth/authorize?state=x',
          expires_at: '2026-11-29T10:00:00.000Z',
        }),
    };
  }

  it('answers /healthz and the setup API, and nothing else', async () => {
    const app = buildSetupServer({ logger, setup: fakeSetup() });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(404);
    const state = await app.inject({ method: 'GET', url: '/setup/api/state' });
    expect(state.statusCode).toBe(200);
    expect(state.headers['cache-control']).toBe('no-store');
    expect(state.json()).toEqual({ state: 'uninitialized' });
    await app.close();
  });

  it('accepts the token as JSON or as a form, never from the query string', async () => {
    const setup = fakeSetup();
    const app = buildSetupServer({ logger, setup });
    await app.inject({ method: 'POST', url: '/setup/api/token', payload: { token: 'jfs_a' } });
    await app.inject({
      method: 'POST',
      url: '/setup/api/origin',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'token=jfs_b&origin=https%3A%2F%2Fjury.example.com&tls_front=on',
    });
    await app.inject({ method: 'POST', url: '/setup/api/token?token=jfs_c' });
    expect(setup.calls.map(({ route, body }) => ({ route, body }))).toEqual([
      { route: 'token', body: { token: 'jfs_a' } },
      {
        route: 'origin',
        body: { token: 'jfs_b', origin: 'https://jury.example.com', tls_front: 'on' },
      },
      { route: 'token', body: undefined },
    ]);
    expect(setup.calls[0]?.ip).toBe('127.0.0.1');
    await app.close();
  });

  it('answers only a loopback Host, against DNS rebinding', async () => {
    const setup = fakeSetup();
    const app = buildSetupServer({ logger, setup });
    const get = (host: string) =>
      app.inject({ method: 'GET', url: '/setup/api/state', headers: { host } });
    for (const host of [
      'localhost',
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
      'LOCALHOST',
    ]) {
      expect((await get(host)).statusCode, host).toBe(200);
    }
    for (const host of [
      'evil.example.com',
      'app:8080',
      '127.0.0.2',
      'localhost.evil.example',
      '[::2]:80',
      'localhost:99999x',
    ]) {
      const response = await get(host);
      expect(response.statusCode, host).toBe(421);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toMatchObject({ status: 421, code: 'misdirected_request' });
    }
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(setup.calls).toHaveLength(5);
    await app.close();
  });

  it('refuses a POST from another origin before reading the token', async () => {
    const setup = fakeSetup();
    const app = buildSetupServer({ logger, setup });
    const post = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/setup/api/token', headers, payload: { token: 'x' } });
    for (const headers of [
      { origin: 'https://evil.example.com' },
      { origin: 'null' },
      { origin: 'ftp://localhost' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const response = await post(headers);
      expect(response.statusCode, JSON.stringify(headers)).toBe(403);
      expect(response.json()).toMatchObject({ code: 'cross_origin' });
    }
    expect(setup.calls).toEqual([]);
    for (const headers of [
      {},
      { origin: 'http://localhost:8080' },
      { origin: 'http://127.0.0.1:8080', 'sec-fetch-site': 'same-origin' },
    ]) {
      expect((await post(headers)).statusCode, JSON.stringify(headers)).toBe(200);
    }
    await app.close();
  });

  it('sends a SetupProblem as problem details, with Retry-After when it has one', async () => {
    const problem = new SetupProblem(
      429,
      'setup_paused',
      'paused',
      { paused_until: '2026-11-29T00:15:00Z' },
      900,
    );
    const app = buildSetupServer({ logger, setup: fakeSetup(problem) });
    const response = await app.inject({ method: 'POST', url: '/setup/api/token', payload: {} });
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('900');
    expect(response.json()).toEqual({
      type: 'about:blank',
      status: 429,
      code: 'setup_paused',
      detail: 'paused',
      paused_until: '2026-11-29T00:15:00Z',
    });
    await app.close();
  });

  it('serves the setup page with a strict CSP and no external resources', async () => {
    const app = buildSetupServer({ logger, setup: fakeSetup() });
    const response = await app.inject({ method: 'GET', url: '/setup' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.body).toContain('action="/setup/api/github/manifest"');
    expect(response.body).not.toMatch(/<script|src=/);
    await app.close();
  });

  it('answers the manifest step with JSON, or with an escaped hand-off form for a browser', async () => {
    const setup = fakeSetup();
    const app = buildSetupServer({ logger, setup });
    const json = await app.inject({
      method: 'POST',
      url: '/setup/api/github/manifest',
      headers: { host: 'LocalHost:9090' },
      payload: { token: 't' },
    });
    expect(json.json()).toEqual(HANDOFF);
    expect(setup.calls[0]?.body).toEqual({ body: { token: 't' }, setupHost: 'localhost:9090' });

    const html = await app.inject({
      method: 'POST',
      url: '/setup/api/github/manifest',
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'token=t',
    });
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain(
      'action="https://github.com/settings/apps/new?state=s&quot;&gt;&lt;script&gt;"',
    );
    expect(html.body).toContain(
      'name="manifest" value="{&quot;name&quot;:&quot;Jury Forge &lt;b&gt;',
    );
    expect(html.body).not.toContain('<script>');
    expect(html.body).not.toContain('<b>x</b>');
    await app.close();
  });

  it('logs request paths without the query, so the callback code never reaches the log', async () => {
    const lines: string[] = [];
    const sink = pino({ level: 'info' }, {
      write: (line: string) => lines.push(line),
    } as unknown as pino.DestinationStream);
    const app = buildSetupServer({ logger: sink, setup: fakeSetup() });
    await app.inject({
      method: 'GET',
      url: '/setup/github/manifest/callback?code=SECRETCODE&state=S',
    });
    const log = lines.join('');
    expect(log).toContain('"path":"/setup/github/manifest/callback"');
    expect(log).not.toContain('SECRETCODE');
    await app.close();
  });

  it('answers the callback and manual entry, and renders a problem as HTML for a browser', async () => {
    const setup = fakeSetup();
    const app = buildSetupServer({ logger, setup });
    const callback = await app.inject({
      method: 'GET',
      url: '/setup/github/manifest/callback?code=c&state=s',
      headers: { accept: 'text/html' },
    });
    expect(callback.statusCode).toBe(200);
    expect(callback.body).toContain(
      'href="https://github.com/apps/jury-forge-x/installations/new"',
    );
    expect(setup.calls[0]).toMatchObject({ route: 'callback', body: { code: 'c', state: 's' } });
    const manual = await app.inject({ method: 'POST', url: '/setup/api/github/app', payload: {} });
    expect(manual.json()).toEqual(CREATED);

    const failing = buildSetupServer({
      logger,
      setup: fakeSetup(new SetupProblem(400, 'setup_intent_invalid', 'Start <again>.')),
    });
    const problem = await failing.inject({
      method: 'GET',
      url: '/setup/github/manifest/callback?code=c&state=s',
      headers: { accept: 'text/html' },
    });
    expect(problem.statusCode).toBe(400);
    expect(problem.headers['content-type']).toContain('text/html');
    expect(problem.body).toContain('Start &lt;again&gt;.');
    expect(problem.body).toContain('<code>setup_intent_invalid</code>');
    await app.close();
    await failing.close();
  });

  it('starts the claim: JSON for a client, a 303 to GitHub for a browser form', async () => {
    const app = buildSetupServer({ logger, setup: fakeSetup() });
    const json = await app.inject({
      method: 'POST',
      url: '/setup/api/claim',
      payload: { token: 't' },
    });
    expect(json.json()).toMatchObject({ authorize_url: expect.stringContaining('github.com') });
    const form = await app.inject({
      method: 'POST',
      url: '/setup/api/claim',
      headers: { accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'token=t',
    });
    expect(form.statusCode).toBe(303);
    expect(form.headers.location).toBe('https://github.com/login/oauth/authorize?state=x');
    await app.close();
  });

  it('hides an unexpected error, and maps malformed or oversized bodies to 4xx', async () => {
    const app = buildSetupServer({ logger, setup: fakeSetup(new Error('db password in here')) });
    const failed = await app.inject({ method: 'POST', url: '/setup/api/token', payload: {} });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toMatchObject({ code: 'internal' });
    expect(failed.body).not.toContain('password');

    const malformed = await app.inject({
      method: 'POST',
      url: '/setup/api/token',
      headers: { 'content-type': 'application/json' },
      payload: '{"token":',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: 'invalid_request' });

    const huge = await app.inject({
      method: 'POST',
      url: '/setup/api/token',
      payload: { token: 'x'.repeat(SETUP_BODY_LIMIT) },
    });
    expect(huge.statusCode).toBe(413);
    await app.close();
  });
});

describe('app server: the web app (WP 1-40)', () => {
  const assets = new Map([
    ['index.html', { bytes: Buffer.from('<title>app</title>'), type: 'text/html; charset=utf-8' }],
  ]);

  it('serves it under /app/ when given a build, and says it is missing when the build is null', async () => {
    const withWeb = buildAppServer({
      logger,
      readiness: async () => allOk,
      origin: fakeOrigin(),
      web: assets,
    });
    const page = await withWeb.inject({
      method: 'GET',
      url: '/app/providers',
      headers: { host: 'review.example.com' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    await withWeb.close();
    const without = buildAppServer({
      logger,
      readiness: async () => allOk,
      origin: fakeOrigin(),
      web: null,
    });
    expect(
      (
        await without.inject({
          method: 'GET',
          url: '/app/',
          headers: { host: 'review.example.com' },
        })
      ).statusCode,
    ).toBe(404);
    await without.close();
  });

  it('does not register /app/ at all when no build was offered', async () => {
    const app = server();
    expect(
      (await app.inject({ method: 'GET', url: '/app/', headers: { host: 'review.example.com' } }))
        .statusCode,
    ).toBe(404);
    await app.close();
  });
});
