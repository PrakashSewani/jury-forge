// WP 1-16c through the real `app` role against PostgreSQL 17: TRUSTED_PROXIES, installation
// selection, the webhook receiver and self-test, and the ADR-0036 `front` proof. GitHub is the
// fixture's fake; the master key, sealing, the store, and the routes are real.
import { createStore, migrate } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, call, claim, form, HOST, ORIGIN, signed, WEBHOOK_SECRET } from './github.fixture.ts';
import { FRONT_RECHECK_MS, GithubSetup } from './github-setup-service.ts';
import { OriginService } from './origin-service.ts';
import { parseTrustedProxies } from './trusted-proxies.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;

async function migratedDatabase(name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  await migrate({ databaseUrl: url.toString() });
  return url.toString();
}

async function query<T>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows as T[];
  } finally {
    await client.end();
  }
}

const json = { 'content-type': 'application/json' };
const PAYLOAD = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 });

describe.runIf(runtime)('GitHub setup after the claim (WP 1-16c)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('selects an installation, verifies the webhook, and keys limits and audit on the client behind TRUSTED_PROXIES', async () => {
    const url = await migratedDatabase('wp116c_setup');
    // The test connects from loopback, so loopback plays Caddy.
    const booted = await boot(url, { trustedProxies: parseTrustedProxies('127.0.0.1/32') });
    const { main, github } = booted;
    try {
      // Before the origin exists, every main-server route is 503 origin_unset.
      const early = await main('/api/webhooks/github', {
        method: 'POST',
        headers: { ...json, 'x-hub-signature-256': signed(PAYLOAD) },
        body: PAYLOAD,
      });
      expect(early.status).toBe(503);
      const { cookie, csrf } = await claim(booted);
      const owner = { cookie, origin: ORIGIN };
      const post = (path: string, fields: Record<string, string>, extra = {}) =>
        main(path, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...owner, ...extra },
          body: form(fields),
        });
      const state = async () =>
        (
          (await (
            await fetch(`http://127.0.0.1:${booted.app.setupPort}/setup/api/state`)
          ).json()) as { next_step: string }
        ).next_step;
      expect(await state()).toBe('installation');

      // Installations: owner only; the list leaves out other Apps and enterprise accounts.
      github.appInstallations.push(
        {
          id: 12,
          app_id: 9001,
          account: { login: 'octocat', type: 'User' },
          repository_selection: 'selected',
          suspended_at: null,
        },
        {
          id: 13,
          app_id: 9001,
          account: { login: 'Sleepy', type: 'Organization' },
          repository_selection: 'all',
          suspended_at: '2026-11-01T00:00:00Z',
        },
        {
          id: 14,
          app_id: 77,
          account: { login: 'Else', type: 'User' },
          repository_selection: 'all',
          suspended_at: null,
        },
        {
          id: 15,
          app_id: 9001,
          account: { slug: 'big-enterprise' },
          repository_selection: 'all',
          suspended_at: null,
        },
      );
      expect((await main('/api/setup/installations')).status).toBe(401);
      const listed = await main('/api/setup/installations', { headers: { cookie } });
      expect(listed.json()).toEqual({
        selected: null,
        install_url: 'https://github.com/apps/jury-forge-test/installations/new',
        installations: [
          {
            id: 11,
            account: 'Acme',
            account_type: 'organization',
            repository_selection: 'all',
            suspended: false,
          },
          {
            id: 12,
            account: 'octocat',
            account_type: 'user',
            repository_selection: 'selected',
            suspended: false,
          },
          {
            id: 13,
            account: 'Sleepy',
            account_type: 'organization',
            repository_selection: 'all',
            suspended: true,
          },
        ],
      });
      const home = await main('/', { headers: { cookie, accept: 'text/html' } });
      expect(home.body).toContain('name="installation_id" value="12"');
      expect(home.body).toContain('Not verified yet');

      // Selection: CSRF, an unknown id, another App's, a suspended one, then the choice.
      expect((await post('/api/setup/installation', { installation_id: '12' })).status).toBe(403);
      expect(
        (
          await post(
            '/api/setup/installation',
            { installation_id: '12', csrf },
            { origin: 'https://evil.example' },
          )
        ).status,
      ).toBe(403);
      for (const [id, code] of [
        ['99', 'installation_not_found'],
        ['14', 'installation_not_found'],
        ['13', 'installation_suspended'],
        ['abc', 'invalid_request'],
      ] as const) {
        expect(
          (await post('/api/setup/installation', { installation_id: id, csrf })).json(),
        ).toMatchObject({ code });
      }
      const chosen = await post(
        '/api/setup/installation',
        { installation_id: '12', csrf },
        { 'x-forwarded-for': '198.51.100.9, 203.0.113.7' },
      );
      expect(chosen.status).toBe(200);
      expect(chosen.json()).toEqual({
        selected: { id: 12, account: 'octocat', account_type: 'user' },
      });
      expect((await post('/api/setup/installation', { installation_id: '12', csrf })).status).toBe(
        200,
      );
      expect(
        (await post('/api/setup/installation', { installation_id: '11', csrf })).json(),
      ).toMatchObject({
        code: 'installation_selected',
      });
      expect(await state()).toBe('webhook');
      // The audit IP is the right-most address that is not a trusted proxy, not the forged first one.
      expect(
        await query(
          url,
          "select host(ip) as ip from audit_events where action = 'installation.selected'",
        ),
      ).toEqual([{ ip: '203.0.113.7' }]);

      // The receiver: JSON only, signed only, on the origin only.
      const deliver = (body: string, headers: Record<string, string>) =>
        main('/api/webhooks/github', { method: 'POST', headers, body });
      const ghHeaders = (guid: string, signature = signed(PAYLOAD)) => ({
        ...json,
        'x-github-delivery': guid,
        'x-github-event': 'ping',
        'x-hub-signature-256': signature,
      });
      expect(
        (await deliver(PAYLOAD, { ...ghHeaders('g-0'), 'content-type': 'text/plain' })).status,
      ).toBe(415);
      expect(
        (await deliver(PAYLOAD, { ...ghHeaders('g-0'), 'x-hub-signature-256': '' })).json(),
      ).toMatchObject({
        code: 'signature_invalid',
      });
      expect((await deliver(`${PAYLOAD} `, ghHeaders('g-0'))).status).toBe(401);
      const misdirected = await call(`http://127.0.0.1:${booted.app.appPort}/api/webhooks/github`, {
        method: 'POST',
        headers: { ...ghHeaders('g-0'), host: `evil.${HOST}` },
        body: PAYLOAD,
      });
      expect(misdirected.status).toBe(421);
      expect(await state()).toBe('webhook');
      const first = await deliver(PAYLOAD, ghHeaders('g-1'));
      expect(first.status).toBe(202);
      expect(first.json()).toEqual({
        accepted: true,
        self_test: true,
        duplicate: false,
        ignored: null,
      });
      expect((await deliver(PAYLOAD, ghHeaders('g-2'))).json()).toEqual({
        accepted: true,
        self_test: false,
        duplicate: false,
        ignored: null,
      });
      expect(await state()).toBe('provider');

      // The self-test: no deliveries yet on GitHub's side, then a redelivery of the newest.
      expect((await post('/api/setup/webhook-test', { csrf })).json()).toMatchObject({
        code: 'no_deliveries',
      });
      github.deliveries = [
        { id: 501, guid: 'g-old', event: 'installation', delivered_at: '2026-11-29T10:00:00Z' },
        { id: 502, guid: 'g-new', event: 'ping', delivered_at: '2026-11-29T11:00:00Z' },
      ];
      const requested = await main('/api/setup/webhook-test', {
        method: 'POST',
        headers: { ...json, ...owner },
        body: JSON.stringify({ csrf }),
      });
      expect(requested.status).toBe(202);
      expect(requested.json()).toMatchObject({ redelivered: 'g-new' });
      expect(github.redelivered).toEqual([502]);
      expect((await deliver(PAYLOAD, ghHeaders('g-new'))).json()).toEqual({
        accepted: true,
        self_test: true,
        duplicate: false,
        ignored: null,
      });
      const status = (await main('/api/setup/webhook-test', { headers: { cookie } })).json();
      expect(status).toMatchObject({
        webhook_url: `${ORIGIN}/api/webhooks/github`,
        verified: { delivery: 'g-new', event: 'ping' },
        tls_mode: 'caddy',
        front_proof: null,
      });
      const after = await main('/', { headers: { cookie } });
      expect(after.body).toContain('Webhook verified · <code>g-new</code>');
      expect(after.body).toContain('Reviewing pull requests in <strong>octocat</strong>');

      // Per-client limit on the public sign-in start: 10 a minute per client, then 429; another
      // client still gets through.
      const startFrom = (ip: string) =>
        main('/api/auth/github', { headers: { 'x-forwarded-for': ip } });
      for (let i = 0; i < 10; i += 1) expect((await startFrom('192.0.2.1')).status).toBe(302);
      const limited = await startFrom('192.0.2.1');
      expect(limited.status).toBe(429);
      expect((await startFrom('192.0.2.2')).status).toBe(302);

      const actions = (await query<{ action: string }>(url, 'select action from audit_events')).map(
        (r) => r.action,
      );
      for (const action of [
        'installation.selected',
        'webhook.verified',
        'webhook.self_test_requested',
      ]) {
        expect(actions).toContain(action);
      }
      // The webhook secret never reaches a log or the audit log.
      const [audit] = await query<{ text: string }>(
        url,
        `select string_agg(row_to_json(a)::text, '\n') as text from audit_events a`,
      );
      expect(booted.lines.join('')).not.toContain(WEBHOOK_SECRET);
      expect(audit?.text).not.toContain(WEBHOOK_SECRET);
    } finally {
      await booted.app.stop();
    }
  });

  it('front mode: tls_front only after a signed delivery and insecure_ssl = 0 on this origin (ADR-0036)', async () => {
    const url = await migratedDatabase('wp116c_front');
    const booted = await boot(url);
    const { main, github } = booted;
    const origin = async () =>
      (
        (await main('/readyz', { headers: { host: '127.0.0.1' } })).json() as {
          origin: Record<string, unknown>;
        }
      ).origin;
    try {
      const { cookie } = await claim(booted, { tlsFront: true });
      expect(await origin()).toEqual({
        state: 'tls_front_unverified',
        frozen: false,
        tls_mode: 'front',
        reason: 'no_verified_delivery',
      });
      // A signed delivery alone is not the proof.
      github.hookConfig.insecure_ssl = '1';
      const delivered = await main('/api/webhooks/github', {
        method: 'POST',
        headers: {
          ...json,
          'x-github-delivery': 'f-1',
          'x-github-event': 'installation',
          'x-hub-signature-256': signed(PAYLOAD),
        },
        body: PAYLOAD,
      });
      expect(delivered.status).toBe(202);
      expect(await origin()).toMatchObject({
        state: 'tls_front_unverified',
        reason: 'proof_pending',
      });
      // The status read runs the hook-config check: insecure_ssl = 1 fails it.
      const failed = (await main('/api/setup/webhook-test', { headers: { cookie } })).json();
      expect(failed).toMatchObject({
        tls_mode: 'front',
        front_proof: { ok: false, reason: 'insecure_ssl' },
      });
      expect(await origin()).toMatchObject({
        state: 'tls_front_unverified',
        reason: 'insecure_ssl',
      });
      // Within the recheck interval GitHub is not asked again.
      const before = github.calls.filter((c) => c === 'GET /app/hook/config').length;
      github.hookConfig.insecure_ssl = 0;
      await main('/api/setup/webhook-test', { headers: { cookie } });
      expect(github.calls.filter((c) => c === 'GET /app/hook/config').length).toBe(before);

      // After the interval (a service with a later clock), the fixed config passes.
      const store = createStore({ databaseUrl: url, maxConnections: 2 });
      try {
        const later = new GithubSetup({
          store,
          origin: new OriginService({
            store,
            publicUrl: null,
            probe: async () => ({ issued: false, reason: 'x' }),
          }),
          github: github.transport,
          masterKey: booted.masterKey,
          now: () => Date.now() + FRONT_RECHECK_MS,
        });
        expect(await later.webhookStatus()).toMatchObject({
          front_proof: { ok: true, reason: null },
        });
      } finally {
        await store.destroy();
      }
      expect(await origin()).toEqual({
        state: 'tls_front',
        frozen: false,
        tls_mode: 'front',
        delivery: 'f-1',
      });
      // The proof is for this origin's webhook URL: GitHub delivering elsewhere would fail it.
      expect(
        await query(
          url,
          "select after->>'ok' as ok from audit_events where action = 'origin.front_proof' order by at",
        ),
      ).toEqual([{ ok: 'false' }, { ok: 'true' }]);
    } finally {
      await booted.app.stop();
    }
  });
});
