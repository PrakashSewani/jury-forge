// WP 1-15b: the bootstrap token and the Stage 1.5 origin step through the real `app` role and
// `main.js setup token`, against a real PostgreSQL 17. DNS and the TLS probe are fakes.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { MasterKey } from '@jury-forge/crypto';
import { type Origin, PAUSE_FAILURES } from '@jury-forge/domain';
import { migrate } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { request } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RunningApp, startApp } from './app.ts';
import type { DnsLookup } from './dns-check.ts';
import type { RoleEnv } from './env.ts';
import { createLogger } from './logger.ts';
import { PEER_BURST } from './setup-service.ts';
import { runSetup } from './setup-token.ts';
import type { TlsProbe } from './tls-probe.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function migratedDatabase(): Promise<string> {
  const name = `wp115b_app_${++databaseCount}`;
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

const PUBLIC_DNS: DnsLookup = {
  resolve4: async (host) => (host === 'lan.example.com' ? ['192.168.1.10'] : ['93.184.215.14']),
  resolve6: async () => Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' })),
};
const KEYS = new Map<string, string>();
const pendingProbe: TlsProbe = async () => ({ issued: false, reason: 'ECONNREFUSED' });

interface Started {
  app: RunningApp;
  lines: Record<string, unknown>[];
  setup: (path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
}

async function start(
  url: string,
  publicUrl: Origin | null = null,
  level = 'info',
): Promise<Started> {
  const lines: Record<string, unknown>[] = [];
  const sink = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n')) if (line !== '') lines.push(JSON.parse(line));
      done();
    },
  });
  const env: RoleEnv = {
    databaseUrl: url,
    // One key per database: a restart must bring the same key, or the probe refuses it.
    masterKey: MasterKey.fromBase64(keyFor(url)),
    logLevel: level as RoleEnv['logLevel'],
    setupBind: { host: '127.0.0.1', port: 0, loopback: true },
    publicUrl,
    trustedProxies: null,
  };
  const app = await startApp({
    env,
    logger: createLogger(env.logLevel, 'app', sink),
    appHost: '127.0.0.1',
    appPort: 0,
    tlsProbe: pendingProbe,
    dns: PUBLIC_DNS,
  });
  const setup = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${app.setupPort}/setup/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, lines, setup };
}

function keyFor(url: string): string {
  let key = KEYS.get(url);
  if (key === undefined) {
    key = randomBytes(32).toString('base64');
    KEYS.set(url, key);
  }
  return key;
}

function loggedToken(lines: Record<string, unknown>[]): string {
  const tokens = lines.map((line) => line['setup_token']).filter((t) => typeof t === 'string');
  expect(tokens).toHaveLength(1);
  return tokens[0] as string;
}

describe.runIf(runtime)('setup API through the app role (WP 1-15b)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('issues a token at start and logs it once, even at LOG_LEVEL=error; a restart does not', async () => {
    const url = await migratedDatabase();
    const first = await start(url, null, 'error');
    let token: string;
    try {
      token = loggedToken(first.lines);
      expect(token).toMatch(/^jfs_[A-Za-z0-9_-]{43}$/);
      const state = await first.setup('state');
      expect(await state.json()).toMatchObject({
        state: 'uninitialized',
        next_step: 'bootstrap_token',
        origin: { url: null, frozen: false, tls_mode: 'caddy' },
        token: { status: 'live', paused_until: null },
      });
    } finally {
      await first.app.stop();
    }
    const second = await start(url);
    try {
      expect(second.lines.some((line) => 'setup_token' in line)).toBe(false);
      expect(second.lines.some((line) => String(line['msg']).includes('setup token is live'))).toBe(
        true,
      );
      // The token from the first start still works.
      expect((await second.setup('token', { token })).status).toBe(200);
    } finally {
      await second.app.stop();
    }
    const [row] = await query<{ text: string }>(
      url,
      `select string_agg(row_to_json(a)::text, '\n') as text from audit_events a`,
    );
    expect(row?.text).not.toContain(token);
  });

  it('activates, sets the origin with the DNS check, and is idempotent on a re-send', async () => {
    const url = await migratedDatabase();
    const { app, lines, setup } = await start(url);
    try {
      const token = loggedToken(lines);
      const activated = await setup('token', { token });
      expect(activated.status).toBe(200);
      expect(await activated.json()).toEqual({ state: 'bootstrapping', next_step: 'origin' });

      const invalid = await setup('origin', { token, origin: 'http://jury.example.com' });
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toMatchObject({ code: 'origin_invalid', reason: 'not_https' });
      const lan = await setup('origin', { token, origin: 'https://lan.example.com' });
      expect(lan.status).toBe(422);
      expect(await lan.json()).toMatchObject({
        code: 'dns_private',
        addresses: ['192.168.1.10'],
      });
      expect((await setup('origin', { token })).status).toBe(400);

      const saved = await setup('origin', { token, origin: 'https://Jury.Example.com' });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({
        origin: 'https://jury.example.com',
        tls_mode: 'caddy',
        frozen: false,
        changed: true,
        origin_readiness: {
          state: 'tls_pending',
          frozen: false,
          tls_mode: 'caddy',
          reason: 'ECONNREFUSED',
        },
        next_step: 'github_app',
      });
      const again = await setup('origin', { token, origin: 'https://jury.example.com' });
      expect(await again.json()).toMatchObject({ changed: false });

      // "I terminate TLS in front" sets the mode, and the main server now pins the Host.
      const front = await setup('origin', {
        token,
        origin: 'https://jury.example.com',
        tls_front: true,
      });
      expect(await front.json()).toMatchObject({
        tls_mode: 'front',
        changed: true,
        origin_readiness: { state: 'tls_front_unverified' },
      });
      // `fetch` cannot set `Host`; undici's `request` can. The stored origin is served, another
      // name is 421 (ADR-0021).
      const hostCall = async (host: string) =>
        (await request(`http://127.0.0.1:${app.appPort}/api/auth/session`, { headers: { host } }))
          .statusCode;
      expect(await hostCall('other.example.com')).toBe(421);
      expect(await hostCall('jury.example.com')).toBe(401);

      const actions = await query<{ action: string; actor_type: string }>(
        url,
        // One transaction writes two rows with the same `at`, so sort by action as well.
        `select action, actor_type from audit_events where action like 'origin.%' order by action`,
      );
      expect(actions).toEqual([
        { action: 'origin.set', actor_type: 'bootstrap_token' },
        { action: 'origin.tls_mode_set', actor_type: 'bootstrap_token' },
        { action: 'origin.tls_mode_set', actor_type: 'bootstrap_token' },
      ]);
    } finally {
      await app.stop();
    }
  });

  it('keeps a PUBLIC_URL origin read-only and still asks for the TLS mode', async () => {
    const url = await migratedDatabase();
    const frozen = { url: 'https://frozen.example.com', host: 'frozen.example.com' };
    const { app, lines, setup } = await start(url, frozen);
    try {
      const token = loggedToken(lines);
      const other = await setup('origin', { token, origin: 'https://jury.example.com' });
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({
        code: 'origin_frozen',
        origin: 'https://frozen.example.com',
      });
      const mode = await setup('origin', { token, tls_front: true });
      expect(await mode.json()).toMatchObject({
        origin: 'https://frozen.example.com',
        frozen: true,
        tls_mode: 'front',
        changed: true,
      });
      const [stored] = await query<{ value: unknown }>(
        url,
        `select value from instance_settings where key = 'origin'`,
      );
      expect(stored?.value).toEqual({ url: null, tls_mode: 'front' });
    } finally {
      await app.stop();
    }
  });

  it('pauses after five wrong tokens and rate-limits a peer before comparing', async () => {
    const url = await migratedDatabase();
    const { app, lines, setup } = await start(url);
    try {
      const token = loggedToken(lines);
      for (let i = 1; i < PAUSE_FAILURES; i++) {
        const wrong = await setup('token', { token: `jfs_wrong${i}` });
        expect(wrong.status).toBe(401);
        expect(await wrong.json()).toMatchObject({ code: 'token_invalid' });
      }
      const fifth = await setup('token', { token: 'jfs_wrong5' });
      expect(fifth.status).toBe(401);
      expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(14 * 60);
      const paused = await setup('token', { token });
      expect(paused.status).toBe(429);
      expect(await paused.json()).toMatchObject({ code: 'setup_paused' });
      // The visible alert: one error line, and the pause in the /readyz body (still 200).
      const alerts = lines.filter((line) => line['code'] === 'setup_paused');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.['level']).toBe(50);
      const ready = await fetch(`http://127.0.0.1:${app.appPort}/readyz`);
      expect(ready.status).toBe(200);
      expect(((await ready.json()) as { setup: unknown }).setup).toEqual({
        state: 'uninitialized',
        token_paused_until: alerts[0]?.['paused_until'],
      });
      expect(
        ((await (await setup('state')).json()) as { token: { paused_until: string } }).token
          .paused_until,
      ).not.toBeNull();

      // PEER_BURST checked requests a minute per peer; this test has used PAUSE_FAILURES + 1.
      const left = PEER_BURST - PAUSE_FAILURES - 1;
      for (let i = 0; i < left; i++) await setup('token', { token });
      const limited = await setup('token', { token });
      expect(limited.status).toBe(429);
      expect(await limited.json()).toMatchObject({ code: 'rate_limited' });
      expect(limited.headers.get('retry-after')).toBe('60');

      const missing = await setup('token', {});
      expect(missing.status).toBe(400);
    } finally {
      await app.stop();
    }
  });

  it('`setup token` rotates: the old token stops working, the new one is printed, not logged', async () => {
    const url = await migratedDatabase();
    const { app, lines, setup } = await start(url);
    const dir = mkdtempSync(join(tmpdir(), 'jf-setup-'));
    try {
      const old = loggedToken(lines);
      const keyFile = join(dir, 'master_key');
      writeFileSync(keyFile, `${randomBytes(32).toString('base64')}\n`);
      chmodSync(keyFile, 0o600);
      let stdout = '';
      let stderr = '';
      const io = {
        stdout: { write: (text: string) => (stdout += text) },
        stderr: { write: (text: string) => (stderr += text) },
      };
      const env = { DATABASE_URL: url, JURY_MASTER_KEY_FILE: keyFile };
      expect(await runSetup(['token'], env, io)).toBe(0);
      expect(stderr).toBe('');
      const fresh = /setup token: (jfs_\S+)/.exec(stdout)?.[1] as string;
      expect(fresh).toMatch(/^jfs_[A-Za-z0-9_-]{43}$/);
      expect(lines.some((line) => JSON.stringify(line).includes(fresh))).toBe(false);

      expect((await setup('token', { token: old })).status).toBe(401);
      expect((await setup('token', { token: fresh })).status).toBe(200);

      expect(await runSetup(['tokens'], env, io)).toBe(2);
      expect(await runSetup(['token'], { JURY_MASTER_KEY_FILE: keyFile }, io)).toBe(1);

      // After the owner claim (WP 1-16) the command refuses and the API says instance_claimed.
      await query(url, `insert into users (github_id, login) values (1, 'owner')`);
      await query(url, 'update orgs set owner_user_id = (select id from users)');
      stderr = '';
      expect(await runSetup(['token'], env, io)).toBe(1);
      expect(stderr).toContain('create-admin');
      const claimed = await setup('token', { token: fresh });
      expect(claimed.status).toBe(409);
      expect(await claimed.json()).toMatchObject({ code: 'instance_claimed' });
    } finally {
      await app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
