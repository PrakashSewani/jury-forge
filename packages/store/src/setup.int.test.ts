// WP 1-15b: the setup state machine and the bootstrap token against a real PostgreSQL 17
// (migration 0008; first-run-setup Stage 1, invariants 1 and 2, acceptance criteria 4 and 7).
import { createHash } from 'node:crypto';
import { PAUSE_FAILURES } from '@jury-forge/domain';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import {
  InstanceClaimedError,
  issueBootstrapToken,
  readSetupState,
  readTokenStatus,
  SetupStepOutOfOrderError,
  transitionSetupState,
  verifyBootstrapToken,
} from './setup.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp115b_setup_${++databaseCount}`;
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
  return {
    store: createStore({ databaseUrl: url.toString(), maxConnections: 12 }),
    url: url.toString(),
  };
}

async function sql<T extends pg.QueryResultRow>(
  url: string,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end();
  }
}

const hashOf = (token: string) => createHash('sha256').update(token).digest();
const TOKEN = 'jfs_the-right-token';
const DAY = 24 * 60 * 60_000;
const host = { type: 'host_cli' };

async function auditActions(url: string): Promise<string[]> {
  const rows = await sql<{ action: string }>(
    url,
    `select action from audit_events where action like 'setup.%' order by at, action`,
  );
  return rows.map((row) => row.action);
}

describe.runIf(runtime)('setup state and bootstrap token (WP 1-15b)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('starts uninitialized with no token', async () => {
    const { store } = await freshStore();
    try {
      expect(await readSetupState(store)).toBe('uninitialized');
      expect(await readTokenStatus(store)).toEqual({
        token: 'none',
        expiresAt: null,
        pausedUntil: null,
      });
    } finally {
      await store.destroy();
    }
  });

  it('issues at boot only when no live token exists, and rotation replaces it', async () => {
    const { store, url } = await freshStore();
    try {
      const first = await issueBootstrapToken(store, {
        hash: hashOf('one'),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      expect(first.issued).toBe(true);
      const again = await issueBootstrapToken(store, {
        hash: hashOf('two'),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      expect(again).toEqual({ issued: false, tokenId: first.tokenId, expiresAt: first.expiresAt });

      const rotated = await issueBootstrapToken(store, {
        hash: hashOf('three'),
        ttlMs: DAY,
        actor: host,
        reason: 'rotated',
      });
      expect(rotated.issued).toBe(true);
      const rows = await sql<{ id: string; disabled_reason: string | null }>(
        url,
        'select id, disabled_reason from bootstrap_tokens order by created_at, id',
      );
      expect(rows).toEqual([
        { id: first.tokenId, disabled_reason: 'rotated' },
        { id: rotated.tokenId, disabled_reason: null },
      ]);
      expect(await auditActions(url)).toEqual(['setup.token_issued', 'setup.token_rotated']);
      // The token value never reaches the audit log, only ids and times.
      const audit = await sql<{ text: string }>(
        url,
        'select row_to_json(a)::text as text from audit_events a',
      );
      expect(audit.map((row) => row.text).join('\n')).not.toMatch(/three|token_hash/);
      expect((await readTokenStatus(store)).token).toBe('live');
    } finally {
      await store.destroy();
    }
  });

  it('replaces an expired token at boot and refuses the expired one', async () => {
    const { store, url } = await freshStore();
    try {
      const old = await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      await sql(
        url,
        `update bootstrap_tokens set created_at = now() - interval '2 days',
           expires_at = now() - interval '1 day' where id = $1`,
        [old.tokenId],
      );
      expect((await readTokenStatus(store)).token).toBe('expired');
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toEqual({
        ok: false,
        code: 'token_unavailable',
        reason: 'expired',
      });
      const fresh = await issueBootstrapToken(store, {
        hash: hashOf('new'),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      expect(fresh.issued).toBe(true);
      const [row] = await sql<{ disabled_reason: string }>(
        url,
        'select disabled_reason from bootstrap_tokens where id = $1',
        [old.tokenId],
      );
      expect(row?.disabled_reason).toBe('expired');
    } finally {
      await store.destroy();
    }
  });

  it('refuses when no token was ever issued', async () => {
    const { store, url } = await freshStore();
    try {
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toEqual({
        ok: false,
        code: 'token_unavailable',
        reason: 'none',
      });
      expect(await auditActions(url)).toEqual(['setup.token_refused']);
    } finally {
      await store.destroy();
    }
  });

  it('activates on the right token: uninitialized -> bootstrapping once, audited', async () => {
    const { store, url } = await freshStore();
    try {
      const issued = await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      const ok = { ok: true, tokenId: issued.tokenId, state: 'bootstrapping' };
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN), ip: '127.0.0.1' })).toEqual(
        ok,
      );
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toEqual(ok);
      expect(await readSetupState(store)).toBe('bootstrapping');
      expect(await auditActions(url)).toEqual([
        'setup.token_issued',
        // Written in one transaction at one time; `order by at, action` puts the state first.
        'setup.state_changed',
        'setup.token_accepted',
        'setup.token_accepted',
      ]);
      const [change] = await sql<{ before: unknown; after: unknown; ip: string }>(
        url,
        `select before, after, host(ip) as ip from audit_events where action = 'setup.state_changed'`,
      );
      expect(change).toEqual({
        before: { state: 'uninitialized' },
        after: { state: 'bootstrapping', step: 'bootstrap_token' },
        ip: '127.0.0.1',
      });
    } finally {
      await store.destroy();
    }
  });

  it('pauses on the fifth failure; even the right token is refused while paused', async () => {
    const { store, url } = await freshStore();
    try {
      await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      for (let i = 1; i < PAUSE_FAILURES; i++) {
        expect(await verifyBootstrapToken(store, { hash: hashOf(`wrong-${i}`) })).toEqual({
          ok: false,
          code: 'token_invalid',
          pausedUntil: null,
        });
      }
      const fifth = await verifyBootstrapToken(store, { hash: null });
      expect(fifth).toMatchObject({ ok: false, code: 'token_invalid' });
      const pausedUntil = (fifth as { pausedUntil: Date }).pausedUntil;
      expect(pausedUntil).toBeInstanceOf(Date);
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toEqual({
        ok: false,
        code: 'setup_paused',
        pausedUntil,
      });
      expect((await readTokenStatus(store)).pausedUntil).toEqual(pausedUntil);
      const [row] = await sql<{ attempts: number }>(url, 'select attempts from bootstrap_tokens');
      expect(row?.attempts).toBe(PAUSE_FAILURES);
      expect(await readSetupState(store)).toBe('uninitialized');
    } finally {
      await store.destroy();
    }
  });

  it('lifts the pause 15 minutes after the failure that started it', async () => {
    const { store, url } = await freshStore();
    try {
      await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      const pauseAt = async (minutesAgo: number) => {
        const org = (await sql<{ id: string }>(url, 'select id from orgs'))[0]?.id;
        await sql(
          url,
          `insert into audit_events (org_id, actor_type, action, at)
           select $1, 'bootstrap_token', a, now() - make_interval(mins => $2)
           from unnest(array['setup.token_failed', 'setup.token_failed', 'setup.token_failed',
                             'setup.token_failed', 'setup.token_failed', 'setup.token_paused']) a`,
          [org, minutesAgo],
        );
      };
      await pauseAt(16);
      expect((await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).ok).toBe(true);
      await pauseAt(14);
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toMatchObject({
        ok: false,
        code: 'setup_paused',
      });
    } finally {
      await store.destroy();
    }
  });

  it('serialises concurrent wrong guesses: exactly one pause, the rest refused unseen', async () => {
    const { store, url } = await freshStore();
    try {
      await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          verifyBootstrapToken(store, { hash: hashOf(`g${i}`) }),
        ),
      );
      const codes = results.map((result) => (result.ok ? 'ok' : result.code)).sort();
      expect(codes).toEqual([...Array(5).fill('setup_paused'), ...Array(5).fill('token_invalid')]);
      expect((await auditActions(url)).filter((a) => a === 'setup.token_paused')).toHaveLength(1);
      const [row] = await sql<{ attempts: number }>(url, 'select attempts from bootstrap_tokens');
      expect(row?.attempts).toBe(5);
    } finally {
      await store.destroy();
    }
  });

  it('closes the token once the owner has claimed: refused, audited, and no new one', async () => {
    const { store, url } = await freshStore();
    try {
      await issueBootstrapToken(store, {
        hash: hashOf(TOKEN),
        ttlMs: DAY,
        actor: { type: 'system' },
        reason: 'boot',
      });
      await sql(url, `insert into users (github_id, login) values (1, 'owner')`);
      await sql(url, 'update orgs set owner_user_id = (select id from users)');
      expect(await verifyBootstrapToken(store, { hash: hashOf(TOKEN) })).toEqual({
        ok: false,
        code: 'instance_claimed',
      });
      expect(await auditActions(url)).toContain('setup.token_after_claim');
      await expect(
        issueBootstrapToken(store, {
          hash: hashOf('x'),
          ttlMs: DAY,
          actor: host,
          reason: 'rotated',
        }),
      ).rejects.toBeInstanceOf(InstanceClaimedError);
    } finally {
      await store.destroy();
    }
  });

  it('moves the state only by compare-and-set along the table', async () => {
    const { store, url } = await freshStore();
    try {
      const move = (
        from: 'uninitialized' | 'bootstrapping',
        to: 'bootstrapping' | 'claimed' | 'ready',
      ) => transitionSetupState(store, { from, to, actor: { type: 'system' }, step: 'test' });
      await expect(move('uninitialized', 'ready')).rejects.toBeInstanceOf(SetupStepOutOfOrderError);
      await expect(move('bootstrapping', 'claimed')).rejects.toBeInstanceOf(
        SetupStepOutOfOrderError,
      );

      // Two tabs make the same first move: one wins, the other is out of order, one audit row.
      const results = await Promise.allSettled([
        move('uninitialized', 'bootstrapping'),
        move('uninitialized', 'bootstrapping'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(SetupStepOutOfOrderError);
      expect((rejected.reason as SetupStepOutOfOrderError).current).toBe('bootstrapping');

      await move('bootstrapping', 'claimed');
      expect(await readSetupState(store)).toBe('claimed');
      expect(await auditActions(url)).toEqual(['setup.state_changed', 'setup.state_changed']);
      const [row] = await sql<{ version: number }>(
        url,
        `select version from instance_settings where key = 'setup_state'`,
      );
      expect(row?.version).toBe(2);
    } finally {
      await store.destroy();
    }
  });
});
