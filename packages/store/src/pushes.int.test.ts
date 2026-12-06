// WP 1-39: moving a session's generation on a push, against a real PostgreSQL 17 (migration 0017).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { advanceGeneration } from './pushes.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh(): Promise<World> {
  const name = `wp139_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 8 });
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const installation = await scope
    .insertInto('installations', {
      forge: 'github',
      base_url: 'https://github.com',
      external_id: '11',
      account_login: 'acme',
      account_type: 'organization',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const repository = await scope
    .insertInto('repositories', {
      installation_id: installation.id,
      external_id: '10',
      full_name: 'acme/orders',
      private: true,
      default_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const session = async (pr: number) =>
    (
      await scope
        .insertInto('pr_sessions', {
          installation_id: installation.id,
          repository_id: repository.id,
          pr_number: pr,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const sessionId = await session(7);
  const otherSessionId = await session(8);
  const thread = async (sid: string, github: string) =>
    (
      await scope
        .insertInto('session_threads', {
          session_id: sid,
          github_thread_id: github,
          created_by: 'agent',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const turn = async (generation: number, status: string, trigger = 'label') =>
    (
      await scope
        .insertInto('session_turns', {
          session_id: sessionId,
          generation,
          trigger,
          status,
          config_snapshot: JSON.stringify({ head_sha: `head-${generation}` }),
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  return { store, orgId, sessionId, turn };
}

interface World {
  store: Store;
  orgId: string;
  sessionId: string;
  turn: (generation: number, status: string, trigger?: string) => Promise<string>;
}

const push = (w: World, headSha: string, over: { pr?: number; installation?: number } = {}) =>
  advanceGeneration(w.store, w.orgId, {
    installationExternalId: over.installation ?? 11,
    repositoryExternalId: 10,
    prNumber: over.pr ?? 7,
    headSha,
  });
const session = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('pr_sessions')
    .select(['generation', 'head_sha'])
    .where('id', '=', w.sessionId)
    .executeTakeFirstOrThrow();
const statuses = async (w: World) =>
  Object.fromEntries(
    (
      await w.store
        .forOrg(w.orgId)
        .selectFrom('session_turns')
        .select(['id', 'status', 'stop_reason'])
        .execute()
    ).map((t) => [t.id, `${t.status}${t.stop_reason ? `:${t.stop_reason}` : ''}`]),
  );
const audits = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select(['before', 'after'])
    .where('action', '=', 'session.pushed')
    .orderBy('at')
    .orderBy('id')
    .execute();

describe.runIf(runtime)('a push moves the session on (WP 1-39)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('moves the generation once for a new head, and stops the turns that were for the old one', async () => {
    const w = await fresh();
    try {
      const queued = await w.turn(0, 'queued');
      const running = await w.turn(0, 'running');
      const done = await w.turn(0, 'completed');
      const reply = await w.turn(0, 'queued', 'reply');
      const out = await push(w, 'new-head');
      expect(out).toMatchObject({ outcome: 'advanced', generation: 1 });
      expect(out.outcome === 'advanced' && out.superseded.map((t) => t.turnId).sort()).toEqual(
        [queued, running, reply].sort(),
      );
      expect(
        out.outcome === 'advanced' && out.superseded.find((t) => t.turnId === running)?.headSha,
      ).toBe('head-0');
      expect(await session(w)).toEqual({ generation: 1, head_sha: 'new-head' });
      expect(await statuses(w)).toEqual({
        [queued]: 'superseded:generation_moved',
        [running]: 'superseded:generation_moved',
        [done]: 'completed',
        [reply]: 'superseded:generation_moved',
      });
      expect((await audits(w)).map((a) => [a.before, a.after])).toEqual([
        [
          { generation: 0, head_sha: null },
          { generation: 1, head_sha: 'new-head', superseded: 3 },
        ],
      ]);
    } finally {
      await w.store.destroy();
    }
  });

  it('a redelivered push (the same head) moves nothing and audits nothing', async () => {
    const w = await fresh();
    try {
      await push(w, 'h1');
      const again = await push(w, 'h1');
      expect(again).toMatchObject({ outcome: 'unchanged', generation: 1 });
      expect((await session(w)).generation).toBe(1);
      expect(await audits(w)).toHaveLength(1);
      expect(await push(w, 'h2')).toMatchObject({ outcome: 'advanced', generation: 2 });
    } finally {
      await w.store.destroy();
    }
  });

  it('two events for the same head at once move the generation once', async () => {
    const w = await fresh();
    try {
      const results = await Promise.all([push(w, 'same'), push(w, 'same'), push(w, 'same')]);
      expect(results.filter((r) => r.outcome === 'advanced')).toHaveLength(1);
      expect((await session(w)).generation).toBe(1);
      expect(await audits(w)).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('does not stop a turn that is already for the new generation', async () => {
    const w = await fresh();
    try {
      await push(w, 'h1');
      const current = await w.turn(1, 'running');
      await push(w, 'h1');
      expect((await statuses(w))[current]).toBe('running');
      await push(w, 'h2');
      expect((await statuses(w))[current]).toBe('superseded:generation_moved');
    } finally {
      await w.store.destroy();
    }
  });

  it('touches nothing for a pull request that has no session, or another installation', async () => {
    const w = await fresh();
    try {
      const turn = await w.turn(0, 'running');
      expect(await push(w, 'x', { pr: 99 })).toEqual({ outcome: 'no_session' });
      expect(await push(w, 'x', { installation: 12 })).toEqual({ outcome: 'no_session' });
      expect(await session(w)).toEqual({ generation: 0, head_sha: null });
      expect((await statuses(w))[turn]).toBe('running');
      expect(await audits(w)).toEqual([]);
    } finally {
      await w.store.destroy();
    }
  });
});
