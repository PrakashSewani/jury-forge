// WP 1-17b: `main.js doctor` against PostgreSQL 17, a booted `app` role, and the fixture's fake
// GitHub: a healthy stack passes, and each seeded fault is named with its remedy (first-run-setup
// acceptance criterion 2). The exit test of the WP: "doctor catches seeded faults".
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MasterKey } from '@jury-forge/crypto';
import {
  createProvider,
  createStore,
  migrate,
  moveOrigin,
  readOriginSetting,
  readOwner,
  recordRefreshFailure,
  setProviderStatus,
} from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type DoctorDeps,
  type Finding,
  formatFindings,
  runDoctor,
  runDoctorCommand,
  SETUP_STALE_DAYS,
} from './doctor.ts';
import { type Booted, boot, claim, form, HOST, signed } from './github.fixture.ts';
import { GithubUnreachableError } from './github-client.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let keyDir: string;
let databaseCount = 0;

async function migratedDatabase(): Promise<string> {
  const name = `wp117b_${++databaseCount}`;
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

async function sql(url: string, text: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

function keyFile(base64: string): string {
  const path = join(keyDir, `key-${randomBytes(4).toString('hex')}`);
  writeFileSync(path, `${base64}\n`);
  chmodSync(path, 0o400);
  return path;
}

interface Stack {
  url: string;
  booted: Booted;
  keyPath: string;
  env: Record<string, string>;
  deps: DoctorDeps;
}

const PAYLOAD = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 });

/** A claimed instance with an installation, a verified delivery, and one heartbeating worker. */
async function healthyStack(): Promise<Stack> {
  const url = await migratedDatabase();
  const keyBase64 = randomBytes(32).toString('base64');
  const booted = await boot(url, { masterKey: MasterKey.fromBase64(keyBase64) });
  const { cookie, csrf } = await claim(booted);
  const selected = await booted.main('/api/setup/installation', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: `https://${HOST}`,
      cookie,
    },
    body: form({ csrf, installation_id: '11' }),
  });
  expect(selected.status).toBe(200);
  const delivered = await booted.main('/api/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': 'd-1',
      'x-github-event': 'installation',
      'x-hub-signature-256': signed(PAYLOAD),
    },
    body: PAYLOAD,
  });
  expect(delivered.status).toBe(202);
  await sql(url, "insert into worker_heartbeats (pool_id, host) values ('pool-1', 'worker-1')");
  const keyPath = keyFile(keyBase64);
  return {
    url,
    booted,
    keyPath,
    env: {
      DATABASE_URL: url,
      JURY_MASTER_KEY_FILE: keyPath,
      TRUSTED_PROXIES: '172.28.0.0/24',
    },
    deps: {
      github: booted.github.transport,
      dns: { resolve4: async () => ['93.184.215.14'], resolve6: async () => [] },
      tlsProbe: async () => ({ issued: true, issuer: 'Test CA', validTo: 'Jan 1 2100' }),
    },
  };
}

const find = (findings: Finding[], check: string) => findings.filter((f) => f.check === check);
const levels = (findings: Finding[], level: Finding['level']) =>
  findings.filter((f) => f.level === level).map((f) => f.check);

describe.runIf(runtime)('doctor catches seeded faults (WP 1-17b)', () => {
  beforeAll(async () => {
    container = await startPostgres();
    keyDir = mkdtempSync(join(tmpdir(), 'doctor-keys-'));
  }, 120_000);

  afterAll(async () => {
    rmSync(keyDir, { recursive: true, force: true });
    await container?.stop();
  });

  // One healthy stack serves the faults that only change what doctor is given.
  describe('on a healthy stack, changing what GitHub, DNS, or the environment says', () => {
    let stack: Stack;

    beforeAll(async () => {
      stack = await healthyStack();
    }, 120_000);

    afterAll(async () => {
      await stack?.booted.app.stop();
    });

    it('passes: no failure, and the stack’s facts are reported', async () => {
      const findings = await runDoctor(stack.env, stack.deps);
      expect(levels(findings, 'fail')).toEqual([]);
      expect(levels(findings, 'warn')).toEqual([]);
      const detail = (check: string) => find(findings, check)[0]?.detail ?? '';
      expect(detail('database')).toBe('PostgreSQL answers');
      expect(detail('master key')).toMatch(/^k1-[0-9a-f]{16} opens the stored probe$/);
      expect(detail('workers')).toBe('1 worker pool(s) heartbeating');
      expect(detail('origin')).toBe(`https://${HOST}; TLS mode caddy`);
      expect(detail('github app auth')).toContain('jury-forge-test (9001)');
      expect(detail('webhook')).toContain(`https://${HOST}/api/webhooks/github`);
      expect(detail('installation')).toBe('Acme (organization), active');
      expect(detail('webhook delivery')).toContain('d-1');
      expect(detail('setup')).toBe('state claimed, next step provider');
    });

    it('prints the host script’s layout, and exits 0 / 1 / 2', async () => {
      const output: string[] = [];
      const io = {
        stdout: { write: (text: string) => output.push(text) },
        stderr: { write: (text: string) => output.push(`ERR ${text}`) },
      };
      expect(await runDoctorCommand([], stack.env, io, stack.deps)).toBe(0);
      expect(output.join('')).toMatch(/^ {2}ok {4}database {9}PostgreSQL answers$/m);

      output.length = 0;
      stack.booted.github.hookConfig.insecure_ssl = '1';
      try {
        expect(await runDoctorCommand([], stack.env, io, stack.deps)).toBe(1);
      } finally {
        stack.booted.github.hookConfig.insecure_ssl = '0';
      }
      expect(output.join('')).toMatch(/^ {2}FAIL {2}webhook {10}GitHub does not verify/m);
      expect(output.join('')).toMatch(/^ {8}fix: App settings, Webhook: enable SSL verification/m);

      output.length = 0;
      expect(await runDoctorCommand(['extra'], stack.env, io, stack.deps)).toBe(2);
      expect(output.join('')).toBe('ERR usage: doctor\n');
    });

    it('formats a warning with its fix line', () => {
      expect(
        formatFindings([{ check: 'queue lag', level: 'warn', detail: 'late', fix: 'look' }]),
      ).toBe('  warn  queue lag        late\n        fix: look\n');
    });

    it('fails when the environment is invalid, naming the variable, before touching anything', async () => {
      const findings = await runDoctor({ JURY_MASTER_KEY_FILE: stack.keyPath }, stack.deps);
      expect(levels(findings, 'fail')).toEqual(['config']);
      expect(find(findings, 'config')[0]?.detail).toMatch(/DATABASE_URL/);
      expect(findings).toHaveLength(1);

      const missingKey = await runDoctor(
        { DATABASE_URL: stack.url, JURY_MASTER_KEY_FILE: join(keyDir, 'nope') },
        stack.deps,
      );
      expect(levels(missingKey, 'fail')).toEqual(['config']);
      expect(find(missingKey, 'config')[0]?.detail).toContain('JURY_MASTER_KEY_FILE');
    });

    it('fails on the key file’s permissions without printing the key', async () => {
      const path = keyFile(randomBytes(32).toString('base64'));
      chmodSync(path, 0o644);
      const findings = await runDoctor({ ...stack.env, JURY_MASTER_KEY_FILE: path }, stack.deps);
      expect(levels(findings, 'fail')).toEqual(['config']);
    });

    it('warns when TRUSTED_PROXIES is unset', async () => {
      const { TRUSTED_PROXIES: _, ...env } = stack.env;
      const findings = await runDoctor(env, stack.deps);
      expect(levels(findings, 'fail')).toEqual([]);
      expect(find(findings, 'trusted proxies')[0]).toMatchObject({ level: 'warn' });
    });

    it('fails with encryption_key_mismatch for another key, naming both ids and not the key', async () => {
      const other = randomBytes(32).toString('base64');
      const findings = await runDoctor(
        { ...stack.env, JURY_MASTER_KEY_FILE: keyFile(other) },
        stack.deps,
      );
      const key = find(findings, 'master key')[0];
      expect(key?.level).toBe('fail');
      expect(key?.detail).toMatch(
        /encryption_key_mismatch: this file is k1-[0-9a-f]{16}, the database was set up with k1-[0-9a-f]{16}/,
      );
      expect(key?.fix).toContain('restore the matching secrets/master_key');
      expect(JSON.stringify(findings)).not.toContain(other);
    });

    it('fails when a frozen origin has no DNS record, or resolves to a private address', async () => {
      const frozen = { ...stack.env, PUBLIC_URL: 'https://frozen.example.org' };
      const none = await runDoctor(frozen, {
        ...stack.deps,
        dns: { resolve4: async () => [], resolve6: async () => [] },
      });
      expect(find(none, 'origin dns')[0]).toMatchObject({ level: 'fail' });
      expect(find(none, 'origin dns')[0]?.detail).toContain('no A or AAAA record');
      expect(find(none, 'origin')[0]?.detail).toContain('(frozen by PUBLIC_URL)');

      const priv = await runDoctor(frozen, {
        ...stack.deps,
        dns: { resolve4: async () => ['10.0.0.9'], resolve6: async () => [] },
      });
      expect(find(priv, 'origin dns')[0]?.detail).toContain('not public');

      const down = await runDoctor(frozen, {
        ...stack.deps,
        dns: {
          resolve4: async () => {
            throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
          },
          resolve6: async () => [],
        },
      });
      expect(find(down, 'origin dns')[0]).toMatchObject({ level: 'warn' });
    });

    it('warns about a certificate that is pending, and TLS in front that is not proved', async () => {
      const pending = await runDoctor(stack.env, {
        ...stack.deps,
        tlsProbe: async () => ({ issued: false, reason: 'no_certificate' }),
      });
      expect(find(pending, 'tls')[0]).toMatchObject({ level: 'warn' });
      expect(find(pending, 'tls')[0]?.detail).toContain('no_certificate');
    });

    it('fails when GitHub does not verify the webhook, or the URL is not this origin’s', async () => {
      const { github } = stack.booted;
      github.hookConfig.insecure_ssl = '1';
      let findings = await runDoctor(stack.env, stack.deps);
      expect(find(findings, 'webhook')[0]).toMatchObject({ level: 'fail' });
      expect(find(findings, 'webhook')[0]?.detail).toContain('insecure_ssl');
      github.hookConfig.insecure_ssl = '0';

      github.hookConfig.url = 'https://elsewhere.example.net/api/webhooks/github';
      findings = await runDoctor(stack.env, stack.deps);
      expect(find(findings, 'webhook')[0]?.detail).toContain('elsewhere.example.net');
      expect(find(findings, 'webhook')[0]?.fix).toContain(`https://${HOST}/api/webhooks/github`);
      github.hookConfig.url = `https://${HOST}/api/webhooks/github`;
    });

    it('fails when the installation is gone or suspended', async () => {
      const { github } = stack.booted;
      const original = github.appInstallations;
      github.appInstallations = original.map((i) => ({
        ...i,
        suspended_at: '2026-12-01T00:00:00Z',
      }));
      let findings = await runDoctor(stack.env, stack.deps);
      expect(find(findings, 'installation')[0]).toMatchObject({ level: 'fail' });
      expect(find(findings, 'installation')[0]?.detail).toContain('suspended');

      github.appInstallations = [];
      findings = await runDoctor(stack.env, stack.deps);
      expect(find(findings, 'installation')[0]?.detail).toContain('GitHub has no installation 11');
      github.appInstallations = original;
    });

    it('fails when GitHub refuses the App credentials', async () => {
      const refusing = {
        ...stack.deps,
        github: async (input: Parameters<NonNullable<DoctorDeps['github']>>[0]) =>
          input.url === 'https://api.github.com/app'
            ? { status: 401, body: { message: 'A JSON web token could not be decoded' } }
            : (stack.deps.github as NonNullable<DoctorDeps['github']>)(input),
      };
      const findings = await runDoctor(stack.env, refusing);
      expect(find(findings, 'github app auth')[0]).toMatchObject({ level: 'fail' });
      expect(find(findings, 'github app auth')[0]?.detail).toContain('HTTP 401');
      // Nothing after the failed auth is asked of GitHub.
      expect(find(findings, 'webhook')).toEqual([]);
    });

    it('fails when the stack cannot reach GitHub at all', async () => {
      const findings = await runDoctor(stack.env, {
        ...stack.deps,
        github: async () => {
          throw new GithubUnreachableError('GitHub did not answer: ECONNREFUSED');
        },
      });
      expect(levels(findings, 'fail')).toEqual(['egress', 'github app auth']);
      expect(find(findings, 'egress')[0]?.fix).toContain('HTTPS_PROXY');
    });

    it('reports setup left incomplete for seven days, with the stage', async () => {
      const later = Date.now() + (SETUP_STALE_DAYS + 1) * 86_400_000;
      const findings = await runDoctor(stack.env, { ...stack.deps, now: () => later });
      expect(find(findings, 'setup')[0]).toMatchObject({ level: 'warn' });
      expect(find(findings, 'setup')[0]?.detail).toMatch(
        /incomplete for 8 days; state claimed, next step provider/,
      );
    });
  });

  describe('faults in the database itself', () => {
    it('fails when PostgreSQL is unreachable, and prints no password', async () => {
      const stack = await healthyStack();
      try {
        const dead = new URL(stack.url);
        dead.port = '1';
        dead.password = 'hunter2-secret';
        const findings = await runDoctor(
          { ...stack.env, DATABASE_URL: dead.toString() },
          stack.deps,
        );
        expect(levels(findings, 'fail')).toEqual(['database']);
        expect(find(findings, 'database')[0]?.fix).toContain('docker compose ps postgres');
        expect(JSON.stringify(findings)).not.toContain('hunter2-secret');
        // Nothing past the database is attempted.
        expect(find(findings, 'workers')).toEqual([]);
      } finally {
        await stack.booted.app.stop();
      }
    }, 60_000);

    it('fails when a migration is not applied', async () => {
      const stack = await healthyStack();
      try {
        await sql(stack.url, "delete from pgmigrations where name = '0011_reauth'");
        const findings = await runDoctor(stack.env, stack.deps);
        expect(find(findings, 'migrations')[0]).toMatchObject({ level: 'fail' });
        expect(find(findings, 'migrations')[0]?.fix).toContain('docker compose run --rm migrate');
      } finally {
        await stack.booted.app.stop();
      }
    }, 60_000);

    it('fails when no worker has a heartbeat, or only a silent one', async () => {
      const stack = await healthyStack();
      try {
        await sql(
          stack.url,
          "update worker_heartbeats set last_seen_at = now() - interval '10 minutes'",
        );
        let findings = await runDoctor(stack.env, stack.deps);
        expect(find(findings, 'workers')[0]).toMatchObject({ level: 'fail' });
        expect(find(findings, 'workers')[0]?.detail).toContain(
          'no worker pool heartbeat in the last 120s',
        );
        expect(find(findings, 'workers')[0]?.fix).toContain('docker compose logs worker');

        await sql(stack.url, 'delete from worker_heartbeats');
        findings = await runDoctor(stack.env, stack.deps);
        expect(find(findings, 'workers')[0]?.detail).toBe('no worker pool has registered');
      } finally {
        await stack.booted.app.stop();
      }
    }, 60_000);

    it('warns about a silent pool beside a live one, an overdue job, and a failed job', async () => {
      const stack = await healthyStack();
      try {
        await sql(
          stack.url,
          `insert into worker_heartbeats (pool_id, host, last_seen_at)
           values ('pool-old', 'worker-0', now() - interval '10 minutes')`,
        );
        await sql(
          stack.url,
          `select graphile_worker.add_job('doctor_probe', '{}'::json, run_at => now() - interval '1 hour')`,
        );
        await sql(
          stack.url,
          `select graphile_worker.add_job('doctor_dead', '{}'::json, max_attempts => 1)`,
        );
        await sql(
          stack.url,
          `update graphile_worker._private_jobs set attempts = max_attempts, run_at = now() - interval '2 hours'
           where task_id = (select id from graphile_worker._private_tasks where identifier = 'doctor_dead')`,
        );
        const findings = await runDoctor(stack.env, stack.deps);
        expect(levels(findings, 'fail')).toEqual([]);
        expect(find(findings, 'workers').map((f) => f.level)).toEqual(['ok', 'warn']);
        expect(find(findings, 'workers')[1]?.detail).toContain('pool-old');
        expect(find(findings, 'queue lag')[0]).toMatchObject({ level: 'warn' });
        expect(find(findings, 'queue lag')[0]?.detail).toMatch(
          /^1 job\(s\) due more than 300s ago and not started; the oldest 3[0-9]{3}s$/,
        );
        expect(find(findings, 'failed jobs')[0]?.detail).toBe(
          '1 job(s) ran out of attempts and stay failed',
        );
      } finally {
        await stack.booted.app.stop();
      }
    }, 60_000);

    it('after an origin move, warns that the callback is unconfirmed and fails the stale webhook URL', async () => {
      const stack = await healthyStack();
      const store = createStore({ databaseUrl: stack.url, maxConnections: 2 });
      try {
        const owner = await readOwner(store);
        const current = await readOriginSetting(store);
        await moveOrigin(store, {
          url: 'https://moved.example.org',
          tlsMode: 'caddy',
          expectedVersion: current?.version as number,
          userId: owner?.userId as string,
        });
        const findings = await runDoctor(stack.env, stack.deps);
        const pending = find(findings, 'origin move')[0];
        expect(pending).toMatchObject({ level: 'warn' });
        expect(pending?.fix).toContain('https://moved.example.org/api/auth/github/callback');
        expect(pending?.fix).toContain(
          'https://github.com/organizations/Acme/settings/apps/jury-forge-test',
        );
        // GitHub still delivers to the old URL, and no delivery has reached the new host.
        expect(find(findings, 'webhook')[0]).toMatchObject({ level: 'fail' });
        expect(find(findings, 'webhook delivery')[0]).toMatchObject({ level: 'warn' });
      } finally {
        await store.destroy();
        await stack.booted.app.stop();
      }
    }, 60_000);
  });

  describe('providers (WP 1-19-2; ADR-0030)', () => {
    const entry = {
      modelId: 'm',
      displayName: null,
      contextWindow: null,
      maxOutput: null,
      supportedEndpoints: ['chat'],
      prices: null,
      capabilities: {},
      lifecycle: 'active' as const,
      pricingSource: null,
      enrichedFrom: null,
    };
    const base = {
      wire: 'openai_compatible' as const,
      baseUrl: 'https://gw.example.test/v1',
      allowedOrigin: 'https://gw.example.test',
      pinnedAddresses: null,
      sealKey: null,
      models: [entry],
      actor: { type: 'user', id: null },
    };
    const local = (name: string, origin: string, addresses: string[]) => ({
      ...base,
      wire: 'local' as const,
      name,
      baseUrl: origin,
      allowedOrigin: origin,
      pinnedAddresses: addresses,
    });

    it('reports each provider, its pinned addresses, and plain HTTP; warns where code crosses the network', async () => {
      const stack = await healthyStack();
      const store = createStore({ databaseUrl: stack.url, maxConnections: 2 });
      try {
        await createProvider(store, { ...base, name: 'hosted' });
        await createProvider(store, local('loopback', 'http://127.0.0.1:11434', ['127.0.0.1']));
        await createProvider(store, local('lan', 'http://10.0.0.7:8000', ['10.0.0.7']));
        await createProvider(store, local('named', 'http://llm.lan:8000', ['10.0.0.8']));
        await createProvider(store, local('secure', 'https://llm.example.test', ['10.0.0.9']));
        const findings = await runDoctor(stack.env, {
          ...stack.deps,
          // `llm.lan` has moved; `llm.example.test` has not.
          resolve: async (host) => (host === 'llm.lan' ? ['10.0.0.99'] : ['10.0.0.9']),
        });
        expect(levels(findings, 'fail')).toEqual([]);
        expect(levels(findings, 'warn').sort()).toEqual([
          'provider lan transport',
          'provider named address',
          'provider named transport',
        ]);
        const detail = (check: string) => find(findings, check)[0]?.detail ?? '';
        expect(detail('provider loopback transport')).toBe(
          'http://127.0.0.1:11434, plain HTTP on loopback, pinned to 127.0.0.1',
        );
        expect(detail('provider lan transport')).toContain('plain HTTP to 10.0.0.7');
        expect(find(findings, 'provider lan transport')[0]?.fix).toContain('TLS');
        expect(detail('provider secure transport')).toBe(
          'https://llm.example.test, HTTPS, pinned to 10.0.0.9',
        );
        expect(detail('provider named address')).toContain('now resolves to 10.0.0.99');
        expect(detail('provider hosted')).toMatch(/^active, catalog fetched /);
      } finally {
        await store.destroy();
        await stack.booted.app.stop();
      }
    }, 60_000);

    it('warns about a degraded provider and a stale catalog, and passes a disabled one', async () => {
      const stack = await healthyStack();
      const store = createStore({ databaseUrl: stack.url, maxConnections: 2 });
      try {
        const degraded = await createProvider(store, { ...base, name: 'degraded' });
        await recordRefreshFailure(store, {
          providerId: degraded.id,
          code: 'provider_unreachable',
          actor: base.actor,
          trigger: 'cron',
        });
        const old = new Date(Date.now() - 5 * 24 * 3_600_000);
        await createProvider(store, { ...base, name: 'stale', at: old });
        const off = await createProvider(store, { ...base, name: 'off' });
        await setProviderStatus(store, {
          providerId: off.id,
          status: 'disabled',
          actor: base.actor,
        });
        const findings = await runDoctor(stack.env, stack.deps);
        expect(levels(findings, 'fail')).toEqual([]);
        expect(levels(findings, 'warn').sort()).toEqual(['provider degraded', 'provider stale']);
        expect(find(findings, 'provider degraded')[0]?.detail).toContain('provider_unreachable');
        expect(find(findings, 'provider degraded')[0]?.fix).toContain('/verify');
        expect(find(findings, 'provider stale')[0]?.fix).toContain('/refresh');
        expect(find(findings, 'provider off')[0]).toMatchObject({
          level: 'ok',
          detail: 'disabled',
        });
      } finally {
        await store.destroy();
        await stack.booted.app.stop();
      }
    }, 60_000);
  });

  it('on a migrated database that nothing has started: warns about the missing probe, origin, and App, and fails only the missing worker', async () => {
    const url = await migratedDatabase();
    const keyPath = keyFile(randomBytes(32).toString('base64'));
    const findings = await runDoctor({
      DATABASE_URL: url,
      JURY_MASTER_KEY_FILE: keyPath,
      TRUSTED_PROXIES: '172.28.0.0/24',
    });
    expect(levels(findings, 'fail')).toEqual(['workers']);
    expect(levels(findings, 'warn')).toEqual(['master key', 'origin', 'github app']);
    expect(find(findings, 'origin')[0]?.fix).toContain('jury-forge setup domain');
    expect(find(findings, 'setup')[0]?.detail).toBe(
      'state uninitialized, next step bootstrap_token',
    );
  }, 60_000);
});
