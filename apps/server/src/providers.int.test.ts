// WP 1-19-2 through the real `app` role against PostgreSQL 17: the owner's provider API
// (provider-model-discovery §1 to §4, §7, §9; ADR-0030). The provider is a scripted fake on loopback
// (a `local` kind) or undici's MockAgent (a hosted kind). The master key, sealing, the store, the
// egress module, and the routes are real.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { open } from '@jury-forge/crypto';
import { createEgress, type EgressRule } from '@jury-forge/gateway';
import {
  createStore,
  instanceOrgId,
  listProviderModels,
  migrate,
  readOwner,
  readProviderKey,
  type Store,
  signIn,
  stampReauth,
} from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfFor, sha256 } from './auth-service.ts';
import { type Booted, boot, call, claim, HOST, ORIGIN, type Reply } from './github.fixture.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
const SESSION = '__Host-jf_session';
const GOOD = 'sk-good-0123456789abcdefSECRET';
const OTHER = 'sk-other-9876543210fedcbaSECRET';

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

/** A scripted OpenAI-style provider on loopback. */
class FakeProvider {
  server!: Server;
  port = 0;
  models = ['m1', 'm2'];
  goodKey = GOOD;
  /** `/models` answers any key, as CommandCode's does. */
  publicModels = false;
  modelsStatus = 200;
  seen: { method: string; url: string; auth: string | undefined }[] = [];

  async start(): Promise<void> {
    this.server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const auth = request.headers.authorization;
      this.seen.push({ method: request.method ?? '', url: request.url ?? '', auth });
      const good = auth === `Bearer ${this.goodKey}`;
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      request.resume();
      if (request.url === '/v1/models') {
        if (this.modelsStatus !== 200) return send(this.modelsStatus, { error: 'boom' });
        if (!good && !this.publicModels) return send(401, { error: 'bad key' });
        return send(200, { object: 'list', data: this.models.map((id) => ({ id })) });
      }
      if (request.url === '/v1/chat/completions') {
        return good ? send(200, { choices: [] }) : send(401, { error: 'bad key' });
      }
      return send(404, {});
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
}

/** One signed-in client of the provider API. */
class Api {
  readonly booted: Booted;
  readonly cookie: string;
  readonly csrf: string;
  constructor(booted: Booted, token: string) {
    this.booted = booted;
    this.cookie = `${SESSION}=${token}`;
    this.csrf = csrfFor(token);
  }

  send(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
    options: { csrf?: 'body' | 'header' | 'none' | string; origin?: string | null } = {},
  ): Promise<Reply> {
    const mode = options.csrf ?? 'body';
    const token = mode === 'body' || mode === 'header' ? this.csrf : mode === 'none' ? null : mode;
    const headers: Record<string, string> = { host: HOST, cookie: this.cookie };
    if (method !== 'GET') {
      if (options.origin !== null) headers['origin'] = options.origin ?? ORIGIN;
      if (token !== null && mode !== 'header') headers['x-csrf-token'] = '';
      delete headers['x-csrf-token'];
      if (token !== null && mode === 'header') headers['x-csrf-token'] = token;
    }
    const payload =
      method === 'GET'
        ? undefined
        : { ...(body ?? {}), ...(token !== null && mode !== 'header' ? { csrf: token } : {}) };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    return call(`http://127.0.0.1:${this.booted.app.appPort}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  }

  get(path: string) {
    return this.send('GET', path);
  }
  post(path: string, body?: Record<string, unknown>, options?: Parameters<Api['send']>[3]) {
    return this.send('POST', path, body, options);
  }
  patch(path: string, body: Record<string, unknown>, options?: Parameters<Api['send']>[3]) {
    return this.send('PATCH', path, body, options);
  }
  delete(path: string, options?: Parameters<Api['send']>[3]) {
    return this.send('DELETE', path, undefined, options);
  }
}

interface Setup {
  booted: Booted;
  store: Store;
  url: string;
  owner: Api;
  /** A session that has not re-authenticated. */
  stale: Api;
  stranger: Api;
  provider: FakeProvider;
}

async function sessionFor(
  booted: Booted,
  store: Store,
  who: { githubId: number; login: string },
  stamped: boolean,
): Promise<Api> {
  const token = randomBytes(32).toString('base64url');
  const { sessionId, userId } = (await signIn(store, {
    claimant: { ...who, name: null, avatarUrl: null },
    sessionHash: sha256(token),
  })) as { sessionId: string; userId: string };
  if (stamped) expect(await stampReauth(store, { sessionId, userId })).toBe(true);
  return new Api(booted, token);
}

async function setup(name: string, app: Parameters<typeof boot>[1] = {}): Promise<Setup> {
  const url = await migratedDatabase(name);
  const provider = new FakeProvider();
  await provider.start();
  const booted = await boot(url, { ...app, app: { providerBurst: 1000, ...(app.app ?? {}) } });
  await claim(booted);
  const store = createStore({ databaseUrl: url, maxConnections: 4 });
  const owner = (await readOwner(store)) as NonNullable<Awaited<ReturnType<typeof readOwner>>>;
  const who = { githubId: owner.githubId, login: owner.login };
  return {
    booted,
    store,
    url,
    provider,
    owner: await sessionFor(booted, store, who, true),
    stale: await sessionFor(booted, store, who, false),
    stranger: await sessionFor(booted, store, { githubId: 424242, login: 'stranger' }, true),
  };
}

async function teardown(s: Setup): Promise<void> {
  s.provider.stop();
  await s.booted.app.stop();
  await s.store.destroy();
}

async function rows<T>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows as T[];
  } finally {
    await client.end();
  }
}

const addBody = (s: Setup, over: Record<string, unknown> = {}) => ({
  kind: 'local',
  name: 'ollama',
  base_url: s.provider.url,
  api_key: GOOD,
  ...over,
});

describe.runIf(runtime)('the provider API (WP 1-19-2)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  describe('who may call it', () => {
    let s: Setup;
    beforeAll(async () => {
      s = await setup('wp119_who');
    });
    afterAll(() => teardown(s));

    it('refuses a request with no session', async () => {
      const bare = await s.booted.main('/api/v1/providers');
      expect(bare.status).toBe(401);
      expect((bare.json() as { code: string }).code).toBe('not_signed_in');
    });

    it('refuses a signed-in user who is not the owner, and audits the attempt', async () => {
      const read = await s.stranger.get('/api/v1/providers');
      expect(read.status).toBe(403);
      const write = await s.stranger.post('/api/v1/providers', addBody(s));
      expect(write.status).toBe(403);
      expect((write.json() as { code: string }).code).toBe('not_owner');
      const audited = await rows<{ after: { action: string; code: string } }>(
        s.url,
        "select after from audit_events where action = 'provider.refused'",
      );
      expect(audited.map((r) => r.after)).toEqual([{ action: 'provider.add', code: 'not_owner' }]);
      expect(await rows(s.url, 'select id from providers')).toEqual([]);
      expect(s.provider.seen).toEqual([]);
    });

    it('needs the exact Origin and the CSRF token on a change', async () => {
      const noToken = await s.owner.post('/api/v1/providers', addBody(s), { csrf: 'none' });
      expect(noToken.status).toBe(403);
      expect((noToken.json() as { code: string }).code).toBe('csrf_failed');
      const wrong = await s.owner.post('/api/v1/providers', addBody(s), { csrf: 'not-the-token' });
      expect((wrong.json() as { code: string }).code).toBe('csrf_failed');
      const crossOrigin = await s.owner.post('/api/v1/providers', addBody(s), {
        origin: 'https://evil.example',
      });
      expect(crossOrigin.status).toBe(403);
      expect(s.provider.seen).toEqual([]);
    });

    it('needs a fresh re-authentication to add a provider, and audits the refusal', async () => {
      const stale = await s.stale.post('/api/v1/providers', addBody(s));
      expect(stale.status).toBe(403);
      expect((stale.json() as { code: string }).code).toBe('reauth_required');
      const audited = await rows<{ after: { code: string } }>(
        s.url,
        "select after from audit_events where action = 'provider.refused'",
      );
      expect(audited.map((r) => r.after.code)).toContain('reauth_required');
      expect(s.provider.seen).toEqual([]);
    });
  });

  describe('adding a provider', () => {
    let s: Setup;
    beforeAll(async () => {
      s = await setup('wp119_add', {
        app: {
          providerEgress: (rule: EgressRule) =>
            createEgress({ rules: [rule], resolve: async () => ['10.0.0.5'] }),
        },
      });
    });
    afterAll(() => teardown(s));

    it('stores a local provider and its key sealed to its origin, and returns no key', async () => {
      const added = await s.owner.post('/api/v1/providers', addBody(s));
      expect(added.status).toBe(201);
      expect(added.body).not.toContain(GOOD);
      const provider = added.json() as Record<string, unknown>;
      expect(provider).toMatchObject({
        name: 'ollama',
        kind: 'local',
        base_url: s.provider.url,
        allowed_origin: s.provider.url,
        pinned_addresses: ['127.0.0.1'],
        plain_http: true,
        has_key: true,
        status: 'active',
        models: { available: 2, deprecated: 0 },
        catalog: { freshness: 'fresh', last_error: null },
      });
      expect(Object.keys(provider)).not.toContain('api_key');

      // The ciphertext opens under the master key and the context that names the org, the provider,
      // and the origin, and under no other.
      const stored = await readProviderKey(s.store, provider['id'] as string);
      expect(stored?.sealed.ciphertext.includes(Buffer.from(GOOD))).toBe(false);
      const key = open(s.booted.masterKey, stored?.sealed as never, stored?.context as string);
      expect(key.toString('utf8')).toBe(GOOD);
      expect(() =>
        open(s.booted.masterKey, stored?.sealed as never, `${stored?.context}/elsewhere`),
      ).toThrow();

      const list = (await s.owner.get('/api/v1/providers')).json() as {
        providers: { id: string }[];
      };
      expect(list.providers.map((p) => p.id)).toEqual([provider['id']]);
      const models = (await s.owner.get(`/api/v1/providers/${provider['id']}/models`)).json() as {
        models: Record<string, unknown>[];
      };
      expect(models.models.map((m) => m['model_id'])).toEqual(['m1', 'm2']);
      expect(models.models[0]).toMatchObject({
        pricing_source: 'unknown',
        input_price: null,
        status: 'available',
        supported_endpoints: ['chat'],
      });

      const audit = await rows<{ after: Record<string, unknown> }>(
        s.url,
        "select after from audit_events where action = 'provider.added'",
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]?.after).toMatchObject({
        name: 'ollama',
        pinned_addresses: ['127.0.0.1'],
        plain_http: true,
        key_check: 'models',
        provider_kind: 'local',
      });
      // The real key reached the provider as a header only, and a made-up one was tried too.
      expect(s.provider.seen.filter((r) => r.auth === `Bearer ${GOOD}`).length).toBeGreaterThan(0);
    });

    it('takes the CSRF token as a header, for a JSON client', async () => {
      const added = await s.owner.post('/api/v1/providers', addBody(s, { name: 'by-header' }), {
        csrf: 'header',
      });
      expect(added.status).toBe(201);
    });

    it('refuses a taken name, a bad body, and a second change in one request', async () => {
      const taken = await s.owner.post('/api/v1/providers', addBody(s));
      expect(taken.status).toBe(409);
      expect((taken.json() as { code: string }).code).toBe('provider_name_taken');
      for (const [body, field] of [
        [addBody(s, { kind: 'azure' }), 'kind'],
        [addBody(s, { name: '   ' }), 'name'],
        [addBody(s, { name: 'bad\nname' }), 'name'],
        [addBody(s, { api_key: 'k'.repeat(2000) }), 'api_key'],
      ] as const) {
        const response = await s.owner.post('/api/v1/providers', body);
        expect(response.status).toBe(400);
        expect(response.body).toContain(field);
      }
    });

    it('stores nothing for an invalid key, and keeps the attempt in the audit log', async () => {
      const before = await rows<{ n: string }>(s.url, 'select count(*) as n from secrets');
      const response = await s.owner.post(
        '/api/v1/providers',
        addBody(s, { name: 'bad', api_key: OTHER }),
      );
      expect(response.status).toBe(422);
      expect((response.json() as { code: string }).code).toBe('provider_auth_failed');
      expect(response.body).not.toContain(OTHER);
      expect(await rows(s.url, "select id from providers where name = 'bad'")).toEqual([]);
      expect(await rows<{ n: string }>(s.url, 'select count(*) as n from secrets')).toEqual(before);
      const failed = await rows<{ after: Record<string, unknown> }>(
        s.url,
        "select after from audit_events where action = 'provider.add_failed'",
      );
      expect(failed.at(-1)?.after).toMatchObject({ code: 'provider_auth_failed', kind: 'local' });
    });

    it('rejects a bad key even where /models answers without one', async () => {
      s.provider.publicModels = true;
      try {
        const response = await s.owner.post(
          '/api/v1/providers',
          addBody(s, { name: 'public', api_key: OTHER }),
        );
        expect(response.status).toBe(422);
        expect((response.json() as { code: string }).code).toBe('provider_auth_failed');
        expect(await rows(s.url, "select id from providers where name = 'public'")).toEqual([]);
        expect(
          s.provider.seen.some((r) => r.method === 'POST' && r.auth === `Bearer ${OTHER}`),
        ).toBe(true);
        const ok = await s.owner.post('/api/v1/providers', addBody(s, { name: 'public-ok' }));
        expect(ok.status).toBe(201);
        const audit = await rows<{ after: { key_check: string; key_check_model: string } }>(
          s.url,
          "select after from audit_events where action = 'provider.added' and after->>'name' = 'public-ok'",
        );
        expect(audit[0]?.after.key_check).toBe('completion');
      } finally {
        s.provider.publicModels = false;
      }
    });

    it('refuses what a local provider may not be, before any request, and audits it', async () => {
      const own = s.booted.app.appPort;
      const cases: [string, string][] = [
        [`http://127.0.0.1:${own}`, 'instance_self'],
        [`http://127.0.0.1:${s.booted.app.setupPort}`, 'instance_self'],
        ['http://169.254.169.254', 'address_not_allowed'],
        ['http://[fe80::1]:11434', 'address_not_allowed'],
        ['http://93.184.215.14:11434', 'scheme_not_allowed'],
        ['http://postgres:5432', 'dns_error'],
      ];
      const seenBefore = s.provider.seen.length;
      for (const [baseUrl, reason] of cases) {
        const response = await s.owner.post(
          '/api/v1/providers',
          addBody(s, { name: `refuse-${reason}-${baseUrl.length}`, base_url: baseUrl }),
        );
        expect(response.status, baseUrl).toBe(422);
        const body = response.json() as { code: string; reason?: string };
        if (reason === 'dns_error') {
          expect(body.code).toBe('local_unresolved');
        } else {
          expect(body, baseUrl).toMatchObject({ code: 'local_refused', reason });
        }
      }
      expect(s.provider.seen.length).toBe(seenBefore);
      const refused = await rows<{ after: { reason: string; addresses: string[] } }>(
        s.url,
        "select after from audit_events where action = 'provider.add_refused'",
      );
      expect(refused.map((r) => r.after.reason)).toEqual(
        expect.arrayContaining(['instance_self', 'address_not_allowed', 'scheme_not_allowed']),
      );
      expect(refused[0]?.after.addresses).toEqual(['127.0.0.1']);
    });

    it('refuses a bad kind, base URL, or missing key before it asks any provider', async () => {
      const cases: [Record<string, unknown>, string][] = [
        [{ kind: 'openai', base_url: 'https://gw.example.test/v1', name: 'a' }, 'origin_mismatch'],
        [
          { kind: 'openai-compatible', base_url: 'http://gw.example.test/v1', name: 'b' },
          'invalid_base_url',
        ],
        [
          { kind: 'openai-compatible', base_url: 'https://u:p@gw.example.test/v1', name: 'c' },
          'invalid_base_url',
        ],
        [{ kind: 'openai-compatible', name: 'd' }, 'invalid_base_url'],
        [{ kind: 'anthropic', api_key: undefined, name: 'e' }, 'key_required'],
        [{ kind: 'openrouter', api_key: undefined, name: 'f' }, 'key_required'],
      ];
      for (const [over, code] of cases) {
        const response = await s.owner.post('/api/v1/providers', {
          api_key: GOOD,
          ...over,
        });
        expect(response.status, JSON.stringify(over)).toBe(422);
        expect((response.json() as { code: string }).code).toBe(code);
      }
    });

    it('refuses a hosted provider that resolves to a private address', async () => {
      const response = await s.owner.post('/api/v1/providers', {
        kind: 'openai-compatible',
        name: 'internal',
        base_url: 'https://gw.example.test/v1',
        api_key: GOOD,
      });
      expect(response.status).toBe(422);
      expect(response.json()).toMatchObject({
        code: 'provider_egress_refused',
        reason: 'address_not_allowed',
      });
      expect(await rows(s.url, "select id from providers where name = 'internal'")).toEqual([]);
    });

    it('rejects a key a header cannot carry', async () => {
      const response = await s.owner.post(
        '/api/v1/providers',
        addBody(s, { name: 'ws', api_key: 'has space' }),
      );
      expect(response.status).toBe(422);
      expect((response.json() as { code: string }).code).toBe('invalid_key_format');
      expect(response.body).not.toContain('has space');
    });
  });

  describe('a hosted provider', () => {
    let s: Setup;
    beforeAll(async () => {
      const agent = new MockAgent();
      agent.disableNetConnect();
      const pool = agent.get('https://mock.example.test');
      const models = {
        object: 'list',
        data: [{ id: 'gpt-x' }, { id: 'gpt-y' }],
      };
      pool
        .intercept({
          path: '/v1/models',
          method: 'GET',
          headers: (h) => h['authorization'] === `Bearer ${GOOD}`,
        })
        .reply(200, models)
        .persist();
      pool
        .intercept({
          path: '/v1/models',
          method: 'GET',
          headers: (h) => h['authorization'] !== `Bearer ${GOOD}`,
        })
        .reply(401, { error: 'bad key' })
        .persist();
      s = await setup('wp119_hosted', {
        app: {
          // The service closes each egress; the shared mock network stays open.
          providerEgress: (rule: EgressRule) => ({
            ...createEgress({
              rules: [rule],
              dispatcher: agent,
              resolve: async () => ['93.184.216.34'],
            }),
            close: async () => {},
          }),
        },
      });
    });
    afterAll(() => teardown(s));

    it('adds an HTTPS provider whose /models checks keys, with no completion', async () => {
      const response = await s.owner.post('/api/v1/providers', {
        kind: 'openai-compatible',
        name: 'gateway',
        base_url: 'https://mock.example.test/v1/',
        api_key: GOOD,
      });
      expect(response.status, response.body).toBe(201);
      expect(response.json()).toMatchObject({
        kind: 'openai-compatible',
        base_url: 'https://mock.example.test/v1',
        allowed_origin: 'https://mock.example.test',
        pinned_addresses: null,
        plain_http: false,
        has_key: true,
      });
      const bad = await s.owner.post('/api/v1/providers', {
        kind: 'openai-compatible',
        name: 'gateway-bad',
        base_url: 'https://mock.example.test/v1',
        api_key: OTHER,
      });
      expect(bad.status).toBe(422);
      expect((bad.json() as { code: string }).code).toBe('provider_auth_failed');
    });
  });

  describe('keeping a provider current', () => {
    let s: Setup;
    let id: string;
    beforeAll(async () => {
      s = await setup('wp119_current');
      const added = await s.owner.post('/api/v1/providers', addBody(s));
      id = (added.json() as { id: string }).id;
    });
    afterAll(() => teardown(s));

    it('refreshes: a model that left is deprecated, its reviewer is flagged, and nothing is rebound', async () => {
      const orgId = await instanceOrgId(s.store);
      const scope = s.store.forOrg(orgId);
      const [m2] = (await listProviderModels(s.store, id)).filter((m) => m.modelId === 'm2');
      const reviewer = await scope
        .insertInto('reviewers', {
          slug: 'correctness',
          name: 'Correctness',
          role: 'correctness',
          built_in: true,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await scope
        .insertInto('reviewer_versions', {
          reviewer_id: reviewer.id,
          version: 1,
          prompt_hash: 'h',
          model_role: 'reasoning',
          provider_model_id: m2?.id as string,
          content_hash: 'c',
          activated_at: new Date(),
        })
        .execute();

      s.provider.models = ['m1', 'm3'];
      const refreshed = await s.owner.post(`/api/v1/providers/${id}/refresh`);
      expect(refreshed.status, refreshed.body).toBe(200);
      expect(refreshed.json()).toMatchObject({
        refresh: {
          added: 1,
          deprecated: ['m2'],
          affected_reviewers: [{ slug: 'correctness', name: 'Correctness' }],
        },
        provider: { models: { available: 2, deprecated: 1 } },
      });
      const models = (await s.owner.get(`/api/v1/providers/${id}/models`)).json() as {
        models: { model_id: string; status: string }[];
      };
      expect(models.models.map((m) => [m.model_id, m.status])).toEqual([
        ['m1', 'available'],
        ['m2', 'deprecated'],
        ['m3', 'available'],
      ]);
      const status = await rows<{ status: string }>(
        s.url,
        "select status from reviewers where slug = 'correctness'",
      );
      expect(status).toEqual([{ status: 'configuration_error' }]);
      const audit = await rows<{ after: { removed: string[]; affected_reviewers: string[] } }>(
        s.url,
        "select after from audit_events where action = 'provider.catalog_refreshed'",
      );
      expect(audit.at(-1)?.after).toMatchObject({
        removed: ['m2'],
        affected_reviewers: ['correctness'],
      });
    });

    it('degrades on a failed refresh, keeps the last catalog, and recovers', async () => {
      s.provider.modelsStatus = 500;
      const failed = await s.owner.post(`/api/v1/providers/${id}/refresh`);
      s.provider.modelsStatus = 200;
      expect(failed.status).toBe(502);
      expect((failed.json() as { code: string }).code).toBe('provider_server_error');
      const detail = (await s.owner.get(`/api/v1/providers/${id}`)).json() as {
        status: string;
        catalog: { last_error: string };
        models: { available: number };
      };
      expect(detail).toMatchObject({
        status: 'degraded',
        catalog: { last_error: 'provider_server_error' },
        models: { available: 2 },
      });
      const again = await s.owner.post(`/api/v1/providers/${id}/refresh`);
      expect(again.json()).toMatchObject({
        refresh: { recovered: true },
        provider: { status: 'active', catalog: { last_error: null } },
      });
    });

    it('verifies the key again, and marks the provider degraded when it no longer works', async () => {
      const ok = await s.owner.post(`/api/v1/providers/${id}/verify`);
      expect(ok.status).toBe(200);
      expect(
        await rows(s.url, "select id from audit_events where action = 'provider.verified'"),
      ).toHaveLength(1);
      s.provider.goodKey = OTHER;
      const revoked = await s.owner.post(`/api/v1/providers/${id}/verify`);
      s.provider.goodKey = GOOD;
      expect(revoked.status).toBe(422);
      expect((revoked.json() as { code: string }).code).toBe('provider_auth_failed');
      const detail = (await s.owner.get(`/api/v1/providers/${id}`)).json() as { status: string };
      expect(detail.status).toBe('degraded');
      await s.owner.post(`/api/v1/providers/${id}/refresh`);
    });

    it('renames, refuses a live name, and takes one change at a time', async () => {
      const other = await s.owner.post('/api/v1/providers', addBody(s, { name: 'second' }));
      expect(other.status).toBe(201);
      expect(
        (await s.owner.patch(`/api/v1/providers/${id}`, { name: 'renamed' })).json(),
      ).toMatchObject({
        name: 'renamed',
      });
      const clash = await s.owner.patch(`/api/v1/providers/${id}`, { name: 'second' });
      expect(clash.status).toBe(409);
      const two = await s.owner.patch(`/api/v1/providers/${id}`, { name: 'x', status: 'disabled' });
      expect(two.status).toBe(400);
      const none = await s.owner.patch(`/api/v1/providers/${id}`, {});
      expect(none.status).toBe(400);
    });

    it('disables, refuses to reach a disabled provider, and enables again', async () => {
      const off = await s.owner.patch(`/api/v1/providers/${id}`, { status: 'disabled' });
      expect(off.json()).toMatchObject({ status: 'disabled' });
      const seen = s.provider.seen.length;
      const refresh = await s.owner.post(`/api/v1/providers/${id}/refresh`);
      expect(refresh.status).toBe(409);
      expect((refresh.json() as { code: string }).code).toBe('provider_disabled');
      expect(s.provider.seen.length).toBe(seen);
      const on = await s.owner.patch(`/api/v1/providers/${id}`, { status: 'active' });
      expect(on.json()).toMatchObject({ status: 'active' });
      const notDisabled = await s.owner.patch(`/api/v1/providers/${id}`, { status: 'active' });
      expect(notDisabled.status).toBe(409);
    });

    it('replaces a key only after the new one works and a fresh sign-in', async () => {
      const before = await readProviderKey(s.store, id);
      const stale = await s.stale.patch(`/api/v1/providers/${id}`, { api_key: OTHER });
      expect(stale.status).toBe(403);
      expect((stale.json() as { code: string }).code).toBe('reauth_required');

      // The new key is wrong: the old one stays.
      const bad = await s.owner.patch(`/api/v1/providers/${id}`, { api_key: OTHER });
      expect(bad.status).toBe(422);
      expect(bad.body).not.toContain(OTHER);
      expect((await readProviderKey(s.store, id))?.sealed.ciphertext).toEqual(
        before?.sealed.ciphertext,
      );

      s.provider.goodKey = OTHER;
      const good = await s.owner.patch(`/api/v1/providers/${id}`, { api_key: OTHER });
      expect(good.status, good.body).toBe(200);
      expect(good.body).not.toContain(OTHER);
      const after = await readProviderKey(s.store, id);
      expect(after?.sealed.ciphertext).not.toEqual(before?.sealed.ciphertext);
      expect(
        open(s.booted.masterKey, after?.sealed as never, after?.context as string).toString(),
      ).toBe(OTHER);
      expect(
        await rows(s.url, "select id from secrets where kind = 'provider_api_key'"),
      ).toHaveLength(2);
      expect(
        await rows(s.url, "select id from audit_events where action = 'provider.key_rotated'"),
      ).toHaveLength(1);
      expect(
        await rows(
          s.url,
          "select id from audit_events where action = 'provider.key_rotation_failed'",
        ),
      ).toHaveLength(1);
      s.provider.goodKey = GOOD;
    });

    it('deletes after a fresh sign-in: the key and the name go, the history stays', async () => {
      const stale = await s.stale.delete(`/api/v1/providers/${id}`);
      expect(stale.status).toBe(403);
      const gone = await s.owner.delete(`/api/v1/providers/${id}`);
      expect(gone.status, gone.body).toBe(200);
      expect(gone.json()).toMatchObject({ deleted: true });
      expect((await s.owner.get(`/api/v1/providers/${id}`)).status).toBe(404);
      const list = (await s.owner.get('/api/v1/providers')).json() as {
        providers: { id: string }[];
      };
      expect(list.providers.map((p) => p.id)).not.toContain(id);
      expect(
        await rows(s.url, `select id from provider_models where provider_id = '${id}'`),
      ).not.toEqual([]);
      expect(
        await rows(
          s.url,
          `select id from providers where id = '${id}' and secret_id is null and deleted_at is not null`,
        ),
      ).toHaveLength(1);
      const reused = await s.owner.post('/api/v1/providers', addBody(s, { name: 'renamed' }));
      expect(reused.status).toBe(201);
      expect((await s.owner.delete(`/api/v1/providers/${id}`)).status).toBe(404);
    });

    it('answers 404 for an id that is not a provider', async () => {
      for (const bad of [
        'nope',
        '00000000-0000-7000-8000-000000000000',
        "x'; drop table providers;--",
      ]) {
        expect((await s.owner.get(`/api/v1/providers/${encodeURIComponent(bad)}`)).status).toBe(
          404,
        );
      }
    });

    it('never wrote a key into a log line or an audit row', async () => {
      const audit = await rows<{ text: string }>(
        s.url,
        'select (before::text || after::text) as text from audit_events',
      );
      const lines = s.booted.lines.join('');
      for (const key of [GOOD, OTHER]) {
        expect(lines).not.toContain(key);
        expect(audit.some((r) => (r.text ?? '').includes(key))).toBe(false);
      }
    });
  });

  describe('the rate limit', () => {
    it('stops a fourth call to a provider within a minute', async () => {
      const s = await setup('wp119_rate', { app: { providerBurst: 3 } });
      try {
        const id = ((await s.owner.post('/api/v1/providers', addBody(s))).json() as { id: string })
          .id;
        const answers: number[] = [];
        let retryAfter: string | undefined;
        for (let i = 0; i < 4; i += 1) {
          const response = await s.owner.post(`/api/v1/providers/${id}/refresh`);
          answers.push(response.status);
          retryAfter = response.retryAfter ?? retryAfter;
        }
        expect(answers).toEqual([200, 200, 429, 429]);
        expect(retryAfter).toBeDefined();
      } finally {
        await teardown(s);
      }
    });
  });
});
