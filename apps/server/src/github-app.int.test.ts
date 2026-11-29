// WP 1-16a: the GitHub App step through the real `app` role against PostgreSQL 17. GitHub is a
// fake transport; the master key, sealing, the store, and the HTTP routes are real.
import { createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { MasterKey, open } from '@jury-forge/crypto';
import { REQUIRED_EVENTS, REQUIRED_PERMISSIONS } from '@jury-forge/domain';
import { createStore, instanceOrgId, migrate, readAppSecret } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RunningApp, startApp } from './app.ts';
import type { DnsLookup } from './dns-check.ts';
import type { RoleEnv } from './env.ts';
import type { GithubResponse, GithubTransport } from './github-client.ts';
import { createLogger } from './logger.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function migratedDatabase(): Promise<string> {
  const name = `wp116a_step_${++databaseCount}`;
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

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const CLIENT_SECRET = `cs_${randomBytes(12).toString('hex')}`;
const WEBHOOK_SECRET = `ws_${randomBytes(12).toString('hex')}`;
const APP = {
  id: 9001,
  slug: 'jury-forge-jury-example-com',
  client_id: 'Iv23.test',
  html_url: 'https://github.com/apps/jury-forge-jury-example-com',
  owner: { login: 'acme', type: 'Organization' },
  permissions: { ...REQUIRED_PERMISSIONS },
  events: [...REQUIRED_EVENTS],
};

type Route = (input: Parameters<GithubTransport>[0]) => GithubResponse;
function fakeGithub(route: Route): GithubTransport & { calls: string[] } {
  const calls: string[] = [];
  const transport: GithubTransport = async (input) => {
    calls.push(`${input.method} ${input.url}`);
    return route(input);
  };
  return Object.assign(transport, { calls });
}

const conversion: Route = () => ({
  status: 201,
  body: { ...APP, pem: PEM, client_secret: CLIENT_SECRET, webhook_secret: WEBHOOK_SECRET },
});

const PUBLIC_DNS: DnsLookup = {
  resolve4: async () => ['93.184.215.14'],
  resolve6: async () => [],
};

async function start(url: string, github: GithubTransport) {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const keyText = randomBytes(32).toString('base64');
  const env: RoleEnv = {
    databaseUrl: url,
    masterKey: MasterKey.fromBase64(keyText),
    logLevel: 'trace',
    setupBind: { host: '127.0.0.1', port: 0, loopback: true },
    publicUrl: null,
    trustedProxies: null,
  };
  const app: RunningApp = await startApp({
    env,
    logger: createLogger('trace', 'app', sink),
    appHost: '127.0.0.1',
    appPort: 0,
    tlsProbe: async () => ({ issued: false, reason: 'ECONNREFUSED' }),
    dns: PUBLIC_DNS,
    github,
  });
  const token = /"setup_token":"(jfs_[^"]+)"/.exec(lines.join(''))?.[1] as string;
  const base = `http://127.0.0.1:${app.setupPort}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const get = (path: string) => fetch(`${base}${path}`);
  const setOrigin = async () =>
    expect(
      (await post('/setup/api/origin', { token, origin: 'https://jury.example.com' })).status,
    ).toBe(200);
  return { app, env, lines, token, base, post, get, setOrigin };
}

describe.runIf(runtime)('GitHub App step through the app role (WP 1-16a)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('runs the manifest flow once, seals the credentials, and moves the next step to the claim', async () => {
    const url = await migratedDatabase();
    const github = fakeGithub(conversion);
    const s = await start(url, github);
    try {
      const early = await s.post('/setup/api/github/manifest', { token: s.token });
      expect(early.status).toBe(409);
      expect(await early.json()).toMatchObject({ code: 'setup_step_out_of_order' });

      await s.setOrigin();
      const started = await s.post('/setup/api/github/manifest', { token: s.token, owner: 'acme' });
      expect(started.status).toBe(200);
      const handoff = (await started.json()) as {
        post_url: string;
        manifest: {
          redirect_url: string;
          hook_attributes: { url: string };
          callback_urls: string[];
        };
      };
      const postUrl = new URL(handoff.post_url);
      expect(postUrl.origin + postUrl.pathname).toBe(
        'https://github.com/organizations/acme/settings/apps/new',
      );
      const state = postUrl.searchParams.get('state') as string;
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(handoff.manifest.redirect_url).toBe(
        `http://127.0.0.1:${s.app.setupPort}/setup/github/manifest/callback`,
      );
      expect(handoff.manifest.hook_attributes.url).toBe(
        'https://jury.example.com/api/webhooks/github',
      );
      expect(handoff.manifest.callback_urls).toEqual([
        'https://jury.example.com/api/auth/github/callback',
      ]);

      const callback = await s.get(`/setup/github/manifest/callback?code=c0de&state=${state}`);
      expect(callback.status).toBe(200);
      expect(await callback.json()).toEqual({
        app: {
          app_id: 9001,
          slug: APP.slug,
          owner: 'acme',
          html_url: APP.html_url,
          created_via: 'manifest',
        },
        install_url: `${APP.html_url}/installations/new`,
        next_step: 'owner_claim',
      });
      expect(github.calls).toEqual(['POST https://api.github.com/app-manifests/c0de/conversions']);

      // The credentials open only under this master key and their own context.
      const store = createStore({ databaseUrl: url, maxConnections: 1 });
      try {
        const orgId = await instanceOrgId(store);
        for (const [kind, plain] of [
          ['github_app_private_key', PEM],
          ['github_client_secret', CLIENT_SECRET],
          ['github_webhook_secret', WEBHOOK_SECRET],
        ] as const) {
          const sealed = await readAppSecret(store, kind);
          expect(open(s.env.masterKey, sealed, `${orgId}/${kind}`).toString()).toBe(plain);
          expect(() => open(s.env.masterKey, sealed, `${orgId}/provider_api_key`)).toThrow();
        }
      } finally {
        await store.destroy();
      }

      // Single use: the same state again is refused.
      const replay = await s.get(`/setup/github/manifest/callback?code=c0de&state=${state}`);
      expect(replay.status).toBe(400);
      expect(await replay.json()).toMatchObject({ code: 'setup_intent_invalid', reason: 'used' });
      expect(github.calls).toHaveLength(1);

      const second = await s.post('/setup/api/github/manifest', { token: s.token });
      expect(await second.json()).toMatchObject({ code: 'github_app_exists' });

      // The App records the origin: setup will not move it, but the TLS mode may still change.
      const moved = await s.post('/setup/api/origin', {
        token: s.token,
        origin: 'https://other.example.com',
      });
      expect(moved.status).toBe(409);
      expect(await moved.json()).toMatchObject({ code: 'setup_step_out_of_order' });
      const front = await s.post('/setup/api/origin', {
        token: s.token,
        origin: 'https://jury.example.com',
        tls_front: true,
      });
      expect(front.status).toBe(200);

      const state2 = (await (await s.get('/setup/api/state')).json()) as Record<string, unknown>;
      expect(state2).toMatchObject({
        state: 'bootstrapping',
        next_step: 'owner_claim',
        github_app: {
          app_id: 9001,
          slug: APP.slug,
          install_url: `${APP.html_url}/installations/new`,
        },
      });

      const log = s.lines.join('');
      for (const secret of [CLIENT_SECRET, WEBHOOK_SECRET, 'BEGIN RSA PRIVATE KEY', state]) {
        expect(log).not.toContain(secret);
      }
      const [audit] = await query<{ text: string }>(
        url,
        `select string_agg(row_to_json(a)::text, '\n') as text from audit_events a`,
      );
      for (const secret of [CLIENT_SECRET, WEBHOOK_SECRET, 'PRIVATE KEY', state]) {
        expect(audit?.text).not.toContain(secret);
      }
      expect(audit?.text).toContain('github_app.created');
    } finally {
      await s.app.stop();
    }
  });

  it('stores nothing when the App on GitHub does not have exactly the pinned surface', async () => {
    const url = await migratedDatabase();
    const github = fakeGithub(() => ({
      status: 201,
      body: {
        ...APP,
        permissions: { ...REQUIRED_PERMISSIONS, administration: 'write' },
        pem: PEM,
        client_secret: CLIENT_SECRET,
        webhook_secret: WEBHOOK_SECRET,
      },
    }));
    const s = await start(url, github);
    try {
      await s.setOrigin();
      const handoff = (await (
        await s.post('/setup/api/github/manifest', { token: s.token })
      ).json()) as {
        post_url: string;
      };
      const state = new URL(handoff.post_url).searchParams.get('state') as string;
      const callback = await s.get(`/setup/github/manifest/callback?code=c&state=${state}`);
      expect(callback.status).toBe(422);
      expect(await callback.json()).toMatchObject({
        code: 'app_surface_mismatch',
        html_url: APP.html_url,
        extra_permissions: ['administration:write'],
      });
      expect(await query(url, "select 1 from secrets where kind like 'github_%'")).toEqual([]);
      expect(await query(url, "select 1 from instance_settings where key = 'github_app'")).toEqual(
        [],
      );
    } finally {
      await s.app.stop();
    }
  });

  it('maps GitHub being unreachable to a typed 503 and spends the state', async () => {
    const url = await migratedDatabase();
    const github: GithubTransport = async () => {
      const { GithubUnreachableError } = await import('./github-client.ts');
      throw new GithubUnreachableError('GitHub did not answer: ECONNREFUSED');
    };
    const s = await start(url, github);
    try {
      await s.setOrigin();
      const handoff = (await (
        await s.post('/setup/api/github/manifest', { token: s.token })
      ).json()) as {
        post_url: string;
      };
      const state = new URL(handoff.post_url).searchParams.get('state') as string;
      const callback = await s.get(`/setup/github/manifest/callback?code=c&state=${state}`);
      expect(callback.status).toBe(503);
      expect(await callback.json()).toMatchObject({ code: 'github_unreachable' });
    } finally {
      await s.app.stop();
    }
  });

  it('accepts a manual entry only when GitHub confirms the App id, key, and client id', async () => {
    const url = await migratedDatabase();
    let status = 200;
    const github = fakeGithub((input) => {
      const jwt = (input.headers['authorization'] ?? '').replace(/^Bearer /, '');
      const [header, payload, signature] = jwt.split('.') as [string, string, string];
      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${header}.${payload}`);
      const valid = verifier.verify(rsa.publicKey, Buffer.from(signature, 'base64url'));
      const iss = JSON.parse(Buffer.from(payload, 'base64url').toString()).iss;
      if (!valid || iss !== '9001') return { status: 401, body: { message: 'Bad credentials' } };
      return { status, body: APP };
    });
    const s = await start(url, github);
    const entry = {
      token: s.token,
      app_id: '9001',
      client_id: 'Iv23.test',
      client_secret: CLIENT_SECRET,
      webhook_secret: WEBHOOK_SECRET,
      private_key: PEM,
    };
    try {
      await s.setOrigin();
      const badKey = await s.post('/setup/api/github/app', { ...entry, private_key: 'nope' });
      expect(await badKey.json()).toMatchObject({ code: 'private_key_invalid' });
      const otherId = await s.post('/setup/api/github/app', { ...entry, app_id: '9002' });
      expect(await otherId.json()).toMatchObject({ code: 'app_credentials_refused' });
      const otherClient = await s.post('/setup/api/github/app', {
        ...entry,
        client_id: 'Iv23.other',
      });
      expect(await otherClient.json()).toMatchObject({ code: 'app_mismatch' });
      status = 500;
      const down = await s.post('/setup/api/github/app', entry);
      expect(down.status).toBe(502);
      expect(await down.json()).toMatchObject({ code: 'github_refused', github_status: 500 });
      status = 200;
      const ok = await s.post('/setup/api/github/app', entry);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        app: { app_id: 9001, created_via: 'manual' },
        next_step: 'owner_claim',
      });
      expect(s.lines.join('')).not.toContain(CLIENT_SECRET);
    } finally {
      await s.app.stop();
    }
  });
});
