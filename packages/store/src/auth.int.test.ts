// WP 1-16b: the owner claim, sessions, and the claim and login intents against PostgreSQL 17
// (migration 0010; first-run-setup Stage 3, acceptance criteria 4, 7, and 9).
import { createHash } from 'node:crypto';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimInstance, readOwner, revokeSession, signIn, useSession } from './auth.ts';
import { consumeSetupIntent, createSetupIntent, IntentError } from './intents.ts';
import { migrate } from './migrations.ts';
import {
  InstanceClaimedError,
  issueBootstrapToken,
  readSetupState,
  verifyBootstrapToken,
} from './setup.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp116b_auth_${++databaseCount}`;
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
    store: createStore({ databaseUrl: url.toString(), maxConnections: 6 }),
    url: url.toString(),
  };
}

async function sql<T extends pg.QueryResultRow>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(text)).rows;
  } finally {
    await client.end();
  }
}

const hashOf = (value: string) => createHash('sha256').update(value).digest();
const OCTO = { githubId: 583231, login: 'octocat', name: 'The Octocat', avatarUrl: null };
const OTHER = { githubId: 1, login: 'mallory', name: null, avatarUrl: null };

/** Setup at `bootstrapping`, with a live token: what the claim expects. */
async function bootstrapped(store: Store): Promise<string> {
  const issued = await issueBootstrapToken(store, {
    hash: hashOf('token'),
    ttlMs: 86_400_000,
    actor: { type: 'system' },
    reason: 'boot',
  });
  const verified = await verifyBootstrapToken(store, { hash: hashOf('token') });
  expect(verified.ok).toBe(true);
  return issued.tokenId;
}

async function actions(url: string): Promise<string[]> {
  const rows = await sql<{ action: string }>(
    url,
    'select action from audit_events order by at, action',
  );
  return rows.map((row) => row.action);
}

describe.runIf(runtime)('owner claim and sessions (WP 1-16b)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('claims in one transaction: owner, org, tokens disabled, state claimed, audit, session', async () => {
    const { store, url } = await freshStore();
    try {
      await bootstrapped(store);
      expect(await readOwner(store)).toBeNull();
      const claimed = await claimInstance(store, {
        claimant: OCTO,
        sessionHash: hashOf('session-1'),
        orgLogin: 'Acme-Corp',
        ip: '203.0.113.7',
        userAgent: 'test-agent',
      });
      expect(await readOwner(store)).toEqual({
        userId: claimed.userId,
        githubId: 583231,
        login: 'octocat',
        name: 'The Octocat',
        avatarUrl: null,
      });
      expect(await sql(url, 'select slug, name from orgs')).toEqual([
        { slug: 'acme-corp', name: 'Acme-Corp' },
      ]);
      expect(await sql(url, 'select disabled_reason from bootstrap_tokens')).toEqual([
        { disabled_reason: 'claimed' },
      ]);
      expect(await readSetupState(store)).toBe('claimed');
      const audited = await actions(url);
      expect(audited).toEqual(
        expect.arrayContaining(['owner_claimed', 'setup.state_changed', 'auth.signed_in']),
      );
      const [owner] = await sql<{ after: unknown; ip: string }>(
        url,
        `select after, host(ip) as ip from audit_events where action = 'owner_claimed'`,
      );
      expect(owner).toEqual({
        after: { github_id: 583231, login: 'octocat', user_agent: 'test-agent' },
        ip: '203.0.113.7',
      });

      const session = await useSession(store, hashOf('session-1'));
      expect(session?.user.login).toBe('octocat');
      // The token is closed: a replay of the old token is refused.
      expect(await verifyBootstrapToken(store, { hash: hashOf('token') })).toEqual({
        ok: false,
        code: 'instance_claimed',
      });
    } finally {
      await store.destroy();
    }
  });

  it('lets exactly one of two concurrent claims win; the other is refused and audited', async () => {
    const { store, url } = await freshStore();
    try {
      await bootstrapped(store);
      const results = await Promise.allSettled([
        claimInstance(store, { claimant: OCTO, sessionHash: hashOf('a'), orgLogin: 'acme' }),
        claimInstance(store, { claimant: OTHER, sessionHash: hashOf('b'), orgLogin: 'acme' }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(InstanceClaimedError);
      expect((await actions(url)).filter((a) => a === 'owner_claimed')).toHaveLength(1);
      expect((await actions(url)).filter((a) => a === 'setup.claim_refused')).toHaveLength(1);
      expect(await sql(url, 'select count(*)::int as n from user_sessions')).toEqual([{ n: 1 }]);
    } finally {
      await store.destroy();
    }
  });

  it('refuses a claim before the token is activated', async () => {
    const { store } = await freshStore();
    try {
      await expect(
        claimInstance(store, { claimant: OCTO, sessionHash: hashOf('a'), orgLogin: 'acme' }),
      ).rejects.toBeInstanceOf(InstanceClaimedError);
      expect(await readOwner(store)).toBeNull();
    } finally {
      await store.destroy();
    }
  });

  it('binds claim intents to the token and login intents to the claimed state', async () => {
    const { store } = await freshStore();
    try {
      const tokenId = await bootstrapped(store);
      await expect(
        createSetupIntent(store, { purpose: 'login', stateHash: hashOf('x'), tokenId }),
      ).rejects.toBeInstanceOf(IntentError);
      await expect(
        createSetupIntent(store, {
          purpose: 'owner_claim_confirm',
          stateHash: hashOf('x'),
          tokenId,
        }),
      ).rejects.toBeInstanceOf(IntentError);

      await createSetupIntent(store, {
        purpose: 'owner_claim',
        stateHash: hashOf('claim'),
        tokenId,
        pkceVerifier: 'verifier-1',
      });
      await createSetupIntent(store, {
        purpose: 'owner_claim_confirm',
        stateHash: hashOf('confirm'),
        tokenId,
        claimant: OCTO,
      });
      await createSetupIntent(store, {
        purpose: 'login',
        stateHash: hashOf('early-login'),
        tokenId: null,
      });
      const use = (purpose: 'owner_claim' | 'owner_claim_confirm' | 'login', state: string) =>
        consumeSetupIntent(store, { purpose, stateHash: hashOf(state) });
      expect(await use('owner_claim', 'claim')).toMatchObject({
        ok: true,
        pkceVerifier: 'verifier-1',
        claimant: null,
      });
      expect(await use('owner_claim_confirm', 'confirm')).toMatchObject({
        ok: true,
        claimant: OCTO,
      });
      expect(await use('login', 'early-login')).toEqual({ ok: false, reason: 'not_claimed' });

      await claimInstance(store, { claimant: OCTO, sessionHash: hashOf('s'), orgLogin: 'acme' });
      await createSetupIntent(store, {
        purpose: 'login',
        stateHash: hashOf('login'),
        tokenId: null,
      });
      expect(await use('login', 'login')).toMatchObject({ ok: true, tokenId: null });
    } finally {
      await store.destroy();
    }
  });

  it('expires sessions on idle and absolute limits, slides the idle limit, and revokes once', async () => {
    const { store, url } = await freshStore();
    try {
      await bootstrapped(store);
      const { userId, sessionId } = await claimInstance(store, {
        claimant: OCTO,
        sessionHash: hashOf('s1'),
        orgLogin: 'acme',
      });
      expect(await useSession(store, hashOf('unknown'))).toBeNull();
      expect(await useSession(store, Buffer.alloc(3))).toBeNull();

      // Last seen two minutes ago: a use slides the idle limit forward.
      await sql(
        url,
        `update user_sessions set last_seen_at = now() - interval '2 minutes',
           idle_expires_at = now() + interval '1 minute'`,
      );
      expect(await useSession(store, hashOf('s1'))).not.toBeNull();
      const [slid] = await sql<{ ok: boolean }>(
        url,
        `select idle_expires_at > now() + interval '7 hours' as ok from user_sessions`,
      );
      expect(slid?.ok).toBe(true);

      await sql(url, `update user_sessions set idle_expires_at = now() - interval '1 second'`);
      expect(await useSession(store, hashOf('s1'))).toBeNull();
      await sql(
        url,
        `update user_sessions set idle_expires_at = now() + interval '1 hour',
           absolute_expires_at = now() - interval '1 second'`,
      );
      expect(await useSession(store, hashOf('s1'))).toBeNull();

      const second = await signIn(store, { claimant: OCTO, sessionHash: hashOf('s2') });
      expect(second.userId).toBe(userId);
      expect(await useSession(store, hashOf('s2'))).not.toBeNull();
      await revokeSession(store, { sessionId: second.sessionId, userId });
      await revokeSession(store, { sessionId: second.sessionId, userId });
      expect(await useSession(store, hashOf('s2'))).toBeNull();
      expect((await actions(url)).filter((a) => a === 'auth.signed_out')).toHaveLength(1);
      expect(sessionId).not.toBe(second.sessionId);
    } finally {
      await store.destroy();
    }
  });
});
