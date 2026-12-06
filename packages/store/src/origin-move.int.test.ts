// WP 1-16d: re-authentication and the origin move against PostgreSQL 17 (migration 0011;
// ADR-0039; first-run-setup Stage 1.5 step 6 and acceptance criterion 18).
import { createHash } from 'node:crypto';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimInstance, revokeSession, signIn, stampReauth, useSession } from './auth.ts';
import { consumeSetupIntent, createSetupIntent, IntentError } from './intents.ts';
import { migrate } from './migrations.ts';
import { OriginConflictError, readOriginSetting, writeOriginSetting } from './origin.ts';
import {
  auditHookUrl,
  moveOrigin,
  OriginMoveLimitError,
  readOriginMoveTimes,
  readPendingOriginMove,
} from './origin-move.ts';
import { issueBootstrapToken, verifyBootstrapToken } from './setup.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp116d_${++databaseCount}`;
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

const hashOf = (value: string) => createHash('sha256').update(value).digest();
const OCTO = { githubId: 583231, login: 'octocat', name: 'The Octocat', avatarUrl: null };

/** A claimed instance on `https://one.example.com`, with the owner's first session. */
async function claimed(store: Store) {
  await issueBootstrapToken(store, {
    hash: hashOf('token'),
    ttlMs: 86_400_000,
    actor: { type: 'system' },
    reason: 'boot',
  });
  await verifyBootstrapToken(store, { hash: hashOf('token') });
  await writeOriginSetting(store, {
    url: 'https://one.example.com',
    tlsMode: 'caddy',
    expectedVersion: null,
    actor: { type: 'bootstrap_token' },
  });
  const { userId, sessionId } = await claimInstance(store, {
    claimant: OCTO,
    sessionHash: hashOf('session-1'),
    orgLogin: 'acme',
  });
  return { userId, sessionId };
}

async function move(
  store: Store,
  userId: string,
  url: string,
  tlsMode: 'caddy' | 'front' = 'caddy',
) {
  const current = await readOriginSetting(store);
  return moveOrigin(store, {
    url,
    tlsMode,
    expectedVersion: current?.version as number,
    userId,
    ip: '203.0.113.7',
    requestId: 'req-1',
  });
}

async function actions(url: string): Promise<string[]> {
  const rows = await sql<{ action: string }>(
    url,
    'select action from audit_events order by at, action',
  );
  return rows.map((row) => row.action);
}

describe.runIf(runtime)('re-authentication and the origin move (WP 1-16d)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  describe('the reauth intent and the session stamp', () => {
    it('binds a reauth intent to the session that asked, and returns it once', async () => {
      const { store } = await freshStore();
      try {
        const { sessionId } = await claimed(store);
        await expect(
          createSetupIntent(store, { purpose: 'reauth', stateHash: hashOf('a'), tokenId: null }),
        ).rejects.toThrow(IntentError);
        await expect(
          createSetupIntent(store, {
            purpose: 'login',
            stateHash: hashOf('b'),
            tokenId: null,
            sessionId,
          }),
        ).rejects.toThrow(IntentError);

        await createSetupIntent(store, {
          purpose: 'reauth',
          stateHash: hashOf('state'),
          tokenId: null,
          sessionId,
          pkceVerifier: 'verifier',
        });
        const used = await consumeSetupIntent(store, {
          purpose: 'reauth',
          stateHash: hashOf('state'),
        });
        expect(used).toMatchObject({ ok: true, sessionId, pkceVerifier: 'verifier' });
        expect(
          await consumeSetupIntent(store, { purpose: 'reauth', stateHash: hashOf('state') }),
        ).toEqual({ ok: false, reason: 'used' });
        // Another purpose never finds it.
        expect(
          await consumeSetupIntent(store, { purpose: 'login', stateHash: hashOf('state') }),
        ).toEqual({ ok: false, reason: 'unknown' });
      } finally {
        await store.destroy();
      }
    });

    it('stamps only the live session of that user, and audits it', async () => {
      const { store, url } = await freshStore();
      try {
        const { userId, sessionId } = await claimed(store);
        expect((await useSession(store, hashOf('session-1')))?.reauthenticatedAt).toBeNull();

        expect(await stampReauth(store, { sessionId, userId: crypto.randomUUID() })).toBe(false);
        expect((await useSession(store, hashOf('session-1')))?.reauthenticatedAt).toBeNull();

        expect(await stampReauth(store, { sessionId, userId, ip: '203.0.113.7' })).toBe(true);
        const session = await useSession(store, hashOf('session-1'));
        expect(session?.reauthenticatedAt).toBeInstanceOf(Date);
        expect(session?.now.getTime()).toBeGreaterThanOrEqual(
          session?.reauthenticatedAt?.getTime() as number,
        );
        expect(await actions(url)).toContain('auth.reauthenticated');

        await revokeSession(store, { sessionId, userId });
        expect(await stampReauth(store, { sessionId, userId })).toBe(false);
      } finally {
        await store.destroy();
      }
    });
  });

  describe('moveOrigin', () => {
    it('writes the origin, audits origin.changed, and ends every session in one transaction', async () => {
      const { store, url } = await freshStore();
      try {
        const { userId } = await claimed(store);
        await signIn(store, { claimant: OCTO, sessionHash: hashOf('session-2') });
        const result = await move(store, userId, 'https://two.example.com', 'front');
        expect(result.sessionsRevoked).toBe(2);
        expect(await readOriginSetting(store)).toMatchObject({
          url: 'https://two.example.com',
          tlsMode: 'front',
        });
        expect(await useSession(store, hashOf('session-1'))).toBeNull();
        expect(await useSession(store, hashOf('session-2'))).toBeNull();

        const rows = await sql<{ action: string; actor_id: string; ip: string; after: unknown }>(
          url,
          `select action, actor_id, ip, after from audit_events
           where action in ('origin.changed', 'origin.tls_mode_set', 'auth.sessions_revoked')
           order by at, action`,
        );
        const names = rows.map((row) => row.action);
        expect(names.filter((name) => name === 'origin.changed')).toHaveLength(1);
        expect(names.filter((name) => name === 'auth.sessions_revoked')).toHaveLength(1);
        // The first origin was stored as `caddy`; the move set `front`.
        expect(names.filter((name) => name === 'origin.tls_mode_set')).toHaveLength(2);
        const changed = rows.find((row) => row.action === 'origin.changed');
        expect(changed).toMatchObject({ actor_id: userId, ip: '203.0.113.7' });
        expect(changed?.after).toEqual({ url: 'https://two.example.com' });
        expect(rows.find((row) => row.action === 'auth.sessions_revoked')?.after).toEqual({
          count: 2,
          reason: 'origin_changed',
        });
      } finally {
        await store.destroy();
      }
    });

    it('refuses the fourth move in an hour and changes nothing', async () => {
      const { store, url } = await freshStore();
      try {
        const { userId } = await claimed(store);
        await move(store, userId, 'https://two.example.com');
        await move(store, userId, 'https://three.example.com');
        await move(store, userId, 'https://four.example.com');
        expect((await readOriginMoveTimes(store)).times).toHaveLength(3);

        // A fresh session after the third move, to see that the refused one does not end it.
        await signIn(store, { claimant: OCTO, sessionHash: hashOf('session-new') });
        const before = await actions(url);
        const refused = await move(store, userId, 'https://five.example.com').catch(
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(OriginMoveLimitError);
        expect((refused as OriginMoveLimitError).retryAt.getTime()).toBeGreaterThan(Date.now());
        expect((await readOriginSetting(store))?.url).toBe('https://four.example.com');
        expect(await useSession(store, hashOf('session-new'))).not.toBeNull();
        expect(await actions(url)).toEqual(before);
      } finally {
        await store.destroy();
      }
    });

    it('is a compare-and-set: a stale version fails and leaves the sessions alone', async () => {
      const { store, url } = await freshStore();
      try {
        const { userId } = await claimed(store);
        const stale = (await readOriginSetting(store))?.version as number;
        await writeOriginSetting(store, {
          url: 'https://other.example.com',
          tlsMode: 'caddy',
          expectedVersion: stale,
          actor: { type: 'system' },
        });
        const before = await actions(url);
        await expect(
          moveOrigin(store, {
            url: 'https://two.example.com',
            tlsMode: 'caddy',
            expectedVersion: stale,
            userId,
          }),
        ).rejects.toBeInstanceOf(OriginConflictError);
        expect((await readOriginSetting(store))?.url).toBe('https://other.example.com');
        expect(await useSession(store, hashOf('session-1'))).not.toBeNull();
        expect(await actions(url)).toEqual(before);
      } finally {
        await store.destroy();
      }
    });

    it('lets only one of two concurrent moves win', async () => {
      const { store } = await freshStore();
      try {
        const { userId } = await claimed(store);
        const version = (await readOriginSetting(store))?.version as number;
        const results = await Promise.allSettled(
          ['https://two.example.com', 'https://three.example.com'].map((target) =>
            moveOrigin(store, { url: target, tlsMode: 'caddy', expectedVersion: version, userId }),
          ),
        );
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = results.find((r) => r.status === 'rejected');
        expect((lost as PromiseRejectedResult).reason).toBeInstanceOf(OriginConflictError);
        expect((await readOriginMoveTimes(store)).times).toHaveLength(1);
      } finally {
        await store.destroy();
      }
    });
  });

  describe('the pending callback', () => {
    it('is pending from a move until a sign-in follows it', async () => {
      const { store } = await freshStore();
      try {
        const { userId } = await claimed(store);
        // The claim's own sign-in is not a move.
        expect(await readPendingOriginMove(store)).toBeNull();

        await move(store, userId, 'https://two.example.com');
        const pending = await readPendingOriginMove(store);
        expect(pending?.origin).toBe('https://two.example.com');

        await signIn(store, { claimant: OCTO, sessionHash: hashOf('session-after') });
        expect(await readPendingOriginMove(store)).toBeNull();

        await move(store, userId, 'https://three.example.com');
        expect((await readPendingOriginMove(store))?.origin).toBe('https://three.example.com');
      } finally {
        await store.destroy();
      }
    });
  });

  describe("setup's own origin corrections", () => {
    it('are not moves: they neither count against the cap nor leave a callback pending', async () => {
      const { store } = await freshStore();
      try {
        const { userId } = await claimed(store);
        // Before the App exists the bootstrap token may still correct the origin.
        const current = await readOriginSetting(store);
        await writeOriginSetting(store, {
          url: 'https://corrected.example.com',
          tlsMode: 'caddy',
          expectedVersion: current?.version as number,
          actor: { type: 'bootstrap_token' },
        });
        expect((await readOriginMoveTimes(store)).times).toEqual([]);
        expect(await readPendingOriginMove(store)).toBeNull();

        // The owner's own move still counts and is pending.
        await move(store, userId, 'https://two.example.com');
        expect((await readOriginMoveTimes(store)).times).toHaveLength(1);
        expect((await readPendingOriginMove(store))?.origin).toBe('https://two.example.com');
      } finally {
        await store.destroy();
      }
    });
  });

  describe('auditHookUrl', () => {
    it('records the two URLs and nothing else', async () => {
      const { store, url } = await freshStore();
      try {
        const { userId } = await claimed(store);
        await auditHookUrl(store, {
          action: 'github_app.hook_url_changed',
          from: 'https://one.example.com/api/webhooks/github',
          to: 'https://two.example.com/api/webhooks/github',
          userId,
          requestId: 'req-9',
        });
        const rows = await sql<{ before: unknown; after: unknown; request_id: string }>(
          url,
          "select before, after, request_id from audit_events where action = 'github_app.hook_url_changed'",
        );
        expect(rows).toEqual([
          {
            before: { url: 'https://one.example.com/api/webhooks/github' },
            after: { url: 'https://two.example.com/api/webhooks/github' },
            request_id: 'req-9',
          },
        ]);
      } finally {
        await store.destroy();
      }
    });
  });
});
