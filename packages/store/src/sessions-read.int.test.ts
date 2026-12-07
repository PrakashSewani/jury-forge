// WP 1-42: reading sessions for the owner's screens, against a real PostgreSQL 17.
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { listSessions, readSession } from './sessions-read.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh() {
  const name = `wp142_${++databases}`;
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
  const reviewer = await scope
    .insertInto('reviewers', { slug: 'correctness', name: 'Correctness', role: 'correctness' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const version = await scope
    .insertInto('reviewer_versions', {
      reviewer_id: reviewer.id,
      version: 1,
      prompt_hash: 'h',
      model_role: 'reasoning',
      content_hash: 'c',
      activated_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const more = async (pr: number) =>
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
  const turn = async (sid: string, status: string, over: Record<string, unknown> = {}) =>
    (
      await scope
        .insertInto('session_turns', {
          session_id: sid,
          generation: 0,
          trigger: 'label',
          status,
          ...over,
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const finding = async (
    sid: string,
    turnId: string,
    fingerprint: string,
    over: Record<string, unknown> = {},
  ) =>
    (
      await scope
        .insertInto('session_findings', {
          session_id: sid,
          turn_id: turnId,
          reviewer_version_id: version.id,
          fingerprint,
          category: 'correctness',
          severity: 'high',
          file: 'src/a.ts',
          line: 3,
          evidence: JSON.stringify({ text: 'const x = 1;', title: 'T', body: 'B' }),
          confidence: 0.8,
          external_id: 555,
          ...over,
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  return { store, orgId, sessionId, otherSessionId, scope, version, more, turn, finding };
}

describe.runIf(runtime)('reading sessions (WP 1-42)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('lists sessions newest activity first, with the latest turn and the findings that still stand', async () => {
    const w = await fresh();
    try {
      const other = w.otherSessionId;
      const t1 = await w.turn(w.sessionId, 'completed', { trigger: 'label' });
      const t2 = await w.turn(w.sessionId, 'running', { trigger: 'reply', intent: 'reply' });
      await w.finding(w.sessionId, t1, 'a', { severity: 'critical' });
      await w.finding(w.sessionId, t1, 'b', { status: 'dismissed' });
      await w.finding(w.sessionId, t1, 'c', { status: 'resolved' });
      await w.scope
        .update('pr_sessions', { last_turn_at: new Date(Date.now() - 3_600_000) })
        .where('id', '=', other)
        .execute();
      await w.scope
        .update('pr_sessions', { last_turn_at: new Date() })
        .where('id', '=', w.sessionId)
        .execute();
      const { sessions, next } = await listSessions(w.store, w.orgId);
      expect(next).toBeNull();
      expect(sessions.map((s) => s.prNumber)).toEqual([7, 8]);
      const first = sessions[0];
      expect(first).toMatchObject({
        repo: 'acme/orders',
        baseUrl: 'https://github.com',
        state: 'created',
        generation: 0,
      });
      expect(first?.latestTurn).toEqual({
        id: t2,
        status: 'running',
        stopReason: null,
        trigger: 'reply',
        intent: 'reply',
      });
      expect(first?.findings).toEqual({ total: 3, standing: 1, critical: 1 });
      expect(sessions[1]?.latestTurn).toBeNull();
      expect(sessions[1]?.findings).toEqual({ total: 0, standing: 0, critical: 0 });
    } finally {
      await w.store.destroy();
    }
  });

  it('filters by state and by repository, and pages without repeating or skipping', async () => {
    const w = await fresh();
    try {
      const ids = [w.sessionId, w.otherSessionId];
      for (const pr of [9, 10, 11]) ids.push(await w.more(pr));
      for (const [i, id] of ids.entries()) {
        await w.scope
          .update('pr_sessions', { last_turn_at: new Date(Date.now() - i * 60_000) })
          .where('id', '=', id)
          .execute();
      }
      await w.scope
        .update('pr_sessions', { state: 'archived' })
        .where('id', '=', ids[4] as string)
        .execute();
      expect(
        (await listSessions(w.store, w.orgId, { state: 'archived' })).sessions.map(
          (s) => s.prNumber,
        ),
      ).toEqual([11]);
      expect((await listSessions(w.store, w.orgId, { repo: 'acme/other' })).sessions).toEqual([]);
      expect((await listSessions(w.store, w.orgId, { repo: 'acme/orders' })).sessions).toHaveLength(
        5,
      );

      const seen: number[] = [];
      let after: { activityAt: Date; id: string } | undefined;
      for (let page = 0; page < 5; page += 1) {
        const got = await listSessions(w.store, w.orgId, { limit: 2, after });
        seen.push(...got.sessions.map((s) => s.prNumber));
        if (got.next === null) break;
        after = got.next;
      }
      expect(seen).toEqual([7, 8, 9, 10, 11]);
      // A page is never larger than the cap, whatever is asked.
      expect((await listSessions(w.store, w.orgId, { limit: 100_000 })).sessions).toHaveLength(5);
    } finally {
      await w.store.destroy();
    }
  });

  it('reads one session whole: turns with route, steps, and coverage; findings with reviewer and feedback; messages with their latest version', async () => {
    const w = await fresh();
    try {
      const t = await w.turn(w.sessionId, 'completed', {
        actor_login: 'writer',
        tokens: 1800,
        cost_micros: 4200,
        config_snapshot: JSON.stringify({
          route: [
            { slug: 'correctness', decision: 'run', reason: null },
            { slug: 'security', decision: 'skip', reason: 'no_model' },
          ],
        }),
      });
      await w.scope
        .insertInto('turn_steps', {
          turn_id: t,
          step: 'fetch',
          input_hash: 'h',
          tokens: 0,
          ms: 120,
        } as never)
        .execute();
      await w.scope
        .insertInto('turn_steps', {
          turn_id: t,
          step: 'juror',
          input_hash: 'h',
          tokens: 1800,
          ms: 4000,
        } as never)
        .execute();
      await w.scope
        .insertInto('coverage_manifests', {
          turn_id: t,
          files: JSON.stringify([
            { path: 'src/a.ts', state: 'reviewed', reason: null },
            { path: 'dist/x.js', state: 'skipped', reason: 'generated' },
          ]),
        } as never)
        .execute();
      const f = await w.finding(w.sessionId, t, 'fp');
      const user = (
        await w.store.instance
          .insertInto('users')
          .values({ github_id: 5, login: 'maintainer', display_name: 'M' } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      await w.scope
        .insertInto('finding_feedback', {
          finding_id: f,
          user_id: user,
          source: 'button',
          verdict: 'wrong',
          reason: 'caller checks',
        } as never)
        .execute();
      const m = (
        await w.scope
          .insertInto('session_messages', {
            session_id: w.sessionId,
            role: 'user',
            author_login: 'maintainer',
            github_comment_id: 9001,
          } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      await w.scope
        .insertInto('message_versions', {
          session_message_id: m,
          body_hash: 'h1',
          body: 'first words',
        } as never)
        .execute();
      await new Promise((r) => setTimeout(r, 10));
      await w.scope
        .insertInto('message_versions', {
          session_message_id: m,
          body_hash: 'h2',
          body: 'edited words',
        } as never)
        .execute();

      const d = await readSession(w.store, w.orgId, w.sessionId);
      expect(d?.session).toMatchObject({
        repo: 'acme/orders',
        prNumber: 7,
        state: 'created',
        headSha: null,
      });
      expect(d?.turns).toHaveLength(1);
      expect(d?.turns[0]).toMatchObject({
        actorLogin: 'writer',
        status: 'completed',
        tokens: 1800,
        costMicros: 4200,
      });
      expect(d?.turns[0]?.route).toEqual([
        { slug: 'correctness', decision: 'run', reason: null },
        { slug: 'security', decision: 'skip', reason: 'no_model' },
      ]);
      expect(d?.turns[0]?.steps.map((s) => s.step)).toEqual(['fetch', 'juror']);
      expect(d?.turns[0]?.coverage).toEqual([
        { path: 'src/a.ts', state: 'reviewed', reason: null },
        { path: 'dist/x.js', state: 'skipped', reason: 'generated' },
      ]);
      expect(d?.findings[0]).toMatchObject({
        reviewer: 'Correctness',
        severity: 'high',
        file: 'src/a.ts',
        line: 3,
        title: 'T',
        body: 'B',
        evidence: 'const x = 1;',
        commentId: 555,
        status: 'open',
      });
      expect(d?.findings[0]?.feedback.map((x) => [x.verdict, x.reason, x.login])).toEqual([
        ['wrong', 'caller checks', 'maintainer'],
      ]);
      expect(d?.messages).toHaveLength(1);
      expect(d?.messages[0]).toMatchObject({
        role: 'user',
        author: 'maintainer',
        commentId: 9001,
        body: 'edited words',
        versions: 2,
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('reads a session with nothing in it, and says there is none for an id it does not have', async () => {
    const w = await fresh();
    try {
      const d = await readSession(w.store, w.orgId, w.sessionId);
      expect(d?.turns).toEqual([]);
      expect(d?.findings).toEqual([]);
      expect(d?.messages).toEqual([]);
      expect(
        await readSession(w.store, w.orgId, '00000000-0000-7000-8000-000000000000'),
      ).toBeNull();
    } finally {
      await w.store.destroy();
    }
  });

  it('keeps one tenant out of another: a session of one org is not read through another org’s scope', async () => {
    const w = await fresh();
    try {
      const otherOrg = '00000000-0000-7000-8000-0000000000ee';
      expect(await readSession(w.store, otherOrg, w.sessionId)).toBeNull();
      expect((await listSessions(w.store, otherOrg)).sessions).toEqual([]);
    } finally {
      await w.store.destroy();
    }
  });
});
