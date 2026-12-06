// WP 1-26: the budget counts and the recorded stop against a real PostgreSQL 17 (migration 0015;
// ADR-0024 section 2).
import {
  decideBudget,
  MAX_AGENT_REPLIES_PER_THREAD,
  MAX_REPLY_TURNS_PER_USER_PER_HOUR,
  MAX_TURNS_PER_SESSION_GENERATION,
} from '@jury-forge/domain';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { readBudgetCounts, recordBudgetStop, suppressedFingerprints } from './safety.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

interface World {
  store: Store;
  orgId: string;
  sessionId: string;
  otherSessionId: string;
  threadId: string;
  otherThreadId: string;
}

async function fresh(): Promise<World> {
  const name = `wp126_${++databases}`;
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
  return {
    store,
    orgId,
    sessionId,
    otherSessionId,
    threadId: await thread(sessionId, 'PRRT_1'),
    otherThreadId: await thread(sessionId, 'PRRT_2'),
  };
}

const addTurn = (w: World, over: Record<string, unknown> = {}) =>
  w.store
    .forOrg(w.orgId)
    .insertInto('session_turns', {
      session_id: w.sessionId,
      generation: 0,
      trigger: 'reply',
      status: 'completed',
      actor_login: 'maintainer',
      ...over,
    } as never)
    .execute();

const addMessage = (w: World, threadId: string, role: 'agent' | 'user', n: number) =>
  w.store
    .forOrg(w.orgId)
    .insertInto('session_messages', {
      session_id: w.sessionId,
      thread_id: threadId,
      role,
      github_comment_id: String(1000 + n),
    })
    .execute();

const query = (w: World, over: Partial<Parameters<typeof readBudgetCounts>[1]> = {}) => ({
  orgId: w.orgId,
  sessionId: w.sessionId,
  generation: 0,
  threadId: w.threadId,
  actorLogin: 'maintainer',
  ...over,
});

describe.runIf(runtime)('budget counts and stops (WP 1-26)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('counts a thread’s agent replies, and only that thread’s', async () => {
    const w = await fresh();
    try {
      for (let i = 0; i < 4; i += 1) await addMessage(w, w.threadId, 'agent', i);
      await addMessage(w, w.threadId, 'user', 50);
      await addMessage(w, w.otherThreadId, 'agent', 60);
      const counts = await readBudgetCounts(w.store, query(w));
      expect(counts.threadAgentReplies).toBe(4);
      expect(
        (await readBudgetCounts(w.store, query(w, { threadId: null }))).threadAgentReplies,
      ).toBe(0);
    } finally {
      await w.store.destroy();
    }
  });

  it('counts a session’s turns for one generation, not a stopped or superseded one', async () => {
    const w = await fresh();
    try {
      for (let i = 0; i < 3; i += 1) await addTurn(w);
      await addTurn(w, { status: 'superseded' });
      await addTurn(w, { status: 'budget_stopped', stop_reason: 'thread_budget' });
      await addTurn(w, { generation: 1 });
      expect((await readBudgetCounts(w.store, query(w))).sessionTurns).toBe(3);
      expect((await readBudgetCounts(w.store, query(w, { generation: 1 }))).sessionTurns).toBe(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('counts a user’s reply turns in the last hour across the installation, ignoring case and others', async () => {
    const w = await fresh();
    try {
      await addTurn(w, { actor_login: 'Maintainer' });
      await addTurn(w, { actor_login: 'maintainer', session_id: w.otherSessionId });
      await addTurn(w, { actor_login: 'someone-else' });
      await addTurn(w, { trigger: 'label' });
      await addTurn(w, { created_at: new Date(Date.now() - 2 * 60 * 60 * 1000) });
      await addTurn(w, { status: 'budget_stopped', stop_reason: 'user_budget' });
      const counts = await readBudgetCounts(w.store, query(w));
      expect(counts.userReplyTurnsLastHour).toBe(2);
      // A caller with no login has no hourly count.
      expect(
        (await readBudgetCounts(w.store, query(w, { actorLogin: null }))).userReplyTurnsLastHour,
      ).toBe(0);
    } finally {
      await w.store.destroy();
    }
  });

  it('stops at each limit, records the stop once, and does not say it twice', async () => {
    const w = await fresh();
    try {
      for (let i = 0; i < MAX_AGENT_REPLIES_PER_THREAD; i += 1)
        await addMessage(w, w.threadId, 'agent', i);
      const first = decideBudget('reply', await readBudgetCounts(w.store, query(w)));
      expect(first).toEqual({ action: 'stop', limit: 'thread', postHandOff: true });
      await recordBudgetStop(w.store, {
        orgId: w.orgId,
        sessionId: w.sessionId,
        generation: 0,
        threadId: w.threadId,
        actorLogin: 'maintainer',
        limit: 'thread',
        trigger: 'reply',
      });

      const again = decideBudget('reply', await readBudgetCounts(w.store, query(w)));
      expect(again).toEqual({ action: 'stop', limit: 'thread', postHandOff: false });
      // The stop did not use up the session's or the user's budget.
      const counts = await readBudgetCounts(w.store, query(w));
      expect(counts.sessionTurns).toBe(0);
      expect(counts.userReplyTurnsLastHour).toBe(0);
      // Another thread is not stopped.
      expect(
        decideBudget(
          'reply',
          await readBudgetCounts(w.store, query(w, { threadId: w.otherThreadId })),
        ),
      ).toEqual({ action: 'proceed' });
      // The stop is audited, without a comment or a secret.
      const audit = await w.store
        .forOrg(w.orgId)
        .selectFrom('audit_events')
        .select(['action', 'after'])
        .where('action', '=', 'turn.budget_stopped')
        .execute();
      expect(audit).toHaveLength(1);
      expect(audit[0]?.after).toEqual({ limit: 'thread', generation: 0, actor: 'maintainer' });
    } finally {
      await w.store.destroy();
    }
  });

  it('stops a session at forty turns and a user at ten replies an hour, each with its own hand-off', async () => {
    const w = await fresh();
    try {
      for (let i = 0; i < MAX_REPLY_TURNS_PER_USER_PER_HOUR; i += 1) await addTurn(w);
      const user = decideBudget('reply', await readBudgetCounts(w.store, query(w)));
      expect(user).toEqual({ action: 'stop', limit: 'user', postHandOff: true });
      await recordBudgetStop(w.store, {
        orgId: w.orgId,
        sessionId: w.sessionId,
        generation: 0,
        threadId: w.threadId,
        actorLogin: 'maintainer',
        limit: 'user',
        trigger: 'reply',
      });
      expect(decideBudget('reply', await readBudgetCounts(w.store, query(w)))).toEqual({
        action: 'stop',
        limit: 'user',
        postHandOff: false,
      });
      // Another person on the same installation is not stopped by it.
      expect(
        decideBudget('reply', await readBudgetCounts(w.store, query(w, { actorLogin: 'other' }))),
      ).toEqual({ action: 'proceed' });

      for (
        let i = 0;
        i < MAX_TURNS_PER_SESSION_GENERATION - MAX_REPLY_TURNS_PER_USER_PER_HOUR;
        i += 1
      ) {
        await addTurn(w, { actor_login: `u${i}` });
      }
      const session = decideBudget(
        'reply',
        await readBudgetCounts(w.store, query(w, { actorLogin: 'fresh' })),
      );
      expect(session).toEqual({ action: 'stop', limit: 'session', postHandOff: true });
      // A new generation (a push) starts the session's count again.
      expect(
        decideBudget(
          'reply',
          await readBudgetCounts(w.store, query(w, { generation: 1, actorLogin: 'fresh' })),
        ),
      ).toEqual({ action: 'proceed' });
    } finally {
      await w.store.destroy();
    }
  });

  it('refuses a session that does not exist', async () => {
    const w = await fresh();
    try {
      await expect(
        readBudgetCounts(w.store, query(w, { sessionId: '00000000-0000-7000-8000-000000000000' })),
      ).rejects.toThrow();
    } finally {
      await w.store.destroy();
    }
  });

  it('says which fingerprints this pull request already has a verdict on: dismissed, or marked wrong', async () => {
    const w = await fresh();
    try {
      const scope = w.store.forOrg(w.orgId);
      const reviewer = await scope
        .insertInto('reviewers', { slug: 'c', name: 'C', role: 'correctness' })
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
      const turn = await scope
        .insertInto('session_turns', {
          session_id: w.sessionId,
          generation: 0,
          trigger: 'label',
          status: 'completed',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const otherTurn = await scope
        .insertInto('session_turns', {
          session_id: w.otherSessionId,
          generation: 0,
          trigger: 'label',
          status: 'completed',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const finding = async (
        sessionId: string,
        turnId: string,
        fingerprint: string,
        status: string,
      ) =>
        (
          await scope
            .insertInto('session_findings', {
              session_id: sessionId,
              turn_id: turnId,
              reviewer_version_id: version.id,
              fingerprint,
              category: 'correctness',
              severity: 'high',
              file: 'a.ts',
              line: 1,
              status,
            } as never)
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
      await finding(w.sessionId, turn.id, 'fp-dismissed', 'dismissed');
      await finding(w.sessionId, turn.id, 'fp-open', 'open');
      await finding(w.sessionId, turn.id, 'fp-resolved', 'resolved');
      const wrongId = await finding(w.sessionId, turn.id, 'fp-wrong', 'open');
      await scope
        .insertInto('finding_feedback', {
          finding_id: wrongId,
          author_login: 'maintainer',
          source: 'button',
          verdict: 'wrong',
        })
        .execute();
      const helpfulId = await finding(w.sessionId, turn.id, 'fp-helpful', 'open');
      await scope
        .insertInto('finding_feedback', {
          finding_id: helpfulId,
          author_login: 'maintainer',
          source: 'button',
          verdict: 'helpful',
        })
        .execute();
      // Another pull request's session dismissed a fingerprint of its own: it does not carry over.
      await finding(w.otherSessionId, otherTurn.id, 'fp-elsewhere', 'dismissed');
      const asked = [
        'fp-dismissed',
        'fp-open',
        'fp-resolved',
        'fp-wrong',
        'fp-helpful',
        'fp-elsewhere',
        'fp-never-seen',
      ];
      const out = await suppressedFingerprints(w.store, w.orgId, w.sessionId, asked);
      expect([...out].sort()).toEqual([
        ['fp-dismissed', 'dismissed'],
        ['fp-wrong', 'wrong'],
      ]);
      expect(await suppressedFingerprints(w.store, w.orgId, w.sessionId, [])).toEqual(new Map());
      expect([
        ...(await suppressedFingerprints(w.store, w.orgId, w.otherSessionId, asked)),
      ]).toEqual([['fp-elsewhere', 'dismissed']]);
    } finally {
      await w.store.destroy();
    }
  });
});
