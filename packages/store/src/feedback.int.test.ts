// WP 1-38: feedback on a finding against a real PostgreSQL 17 (data-model `finding_feedback`).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FindingNotFoundError, listFeedback, recordFeedback } from './feedback.ts';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { suppressedFingerprints } from './safety.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

interface World {
  store: Store;
  orgId: string;
  sessionId: string;
  finding: (fingerprint: string) => Promise<string>;
  userA: string;
  userB: string;
}

async function fresh(): Promise<World> {
  const name = `wp138_${++databases}`;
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
      session_id: sessionId,
      generation: 0,
      trigger: 'label',
      status: 'completed',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const user = async (githubId: number, login: string) =>
    (
      await store.instance
        .insertInto('users')
        .values({ github_id: githubId, login, display_name: login } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  return {
    store,
    orgId,
    sessionId,
    userA: await user(1001, 'alice'),
    userB: await user(1002, 'bob'),
    finding: async (fingerprint: string) =>
      (
        await scope
          .insertInto('session_findings', {
            session_id: sessionId,
            turn_id: turn.id,
            reviewer_version_id: version.id,
            fingerprint,
            category: 'correctness',
            severity: 'high',
            file: 'a.ts',
            line: 1,
          } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  };
}

const audits = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select(['actor_id', 'before', 'after'])
    .where('action', '=', 'finding.feedback')
    .orderBy('at')
    .orderBy('id')
    .execute();

describe.runIf(runtime)('feedback on a finding (WP 1-38)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('records a verdict with its reason and the person, audited', async () => {
    const w = await fresh();
    try {
      const id = await w.finding('fp-1');
      const out = await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'wrong',
        reason: 'the caller checks it',
      });
      expect(out.changed).toBe(true);
      expect(out.feedback).toMatchObject({
        findingId: id,
        verdict: 'wrong',
        reason: 'the caller checks it',
        source: 'button',
        login: 'alice',
      });
      expect((await audits(w)).map((a) => [a.actor_id, a.before, a.after])).toEqual([
        [w.userA, null, { verdict: 'wrong', reason: 'the caller checks it' }],
      ]);
      expect((await listFeedback(w.store, w.orgId, id))?.map((f) => f.verdict)).toEqual(['wrong']);
    } finally {
      await w.store.destroy();
    }
  });

  it('a person has one verdict a finding: a new one replaces it, and the audit log keeps both', async () => {
    const w = await fresh();
    try {
      const id = await w.finding('fp-1');
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'wrong',
        reason: null,
      });
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'helpful',
        reason: null,
      });
      expect((await listFeedback(w.store, w.orgId, id))?.map((f) => f.verdict)).toEqual([
        'helpful',
      ]);
      expect((await audits(w)).map((a) => [a.before, a.after])).toEqual([
        [null, { verdict: 'wrong', reason: null }],
        [
          { verdict: 'wrong', reason: null },
          { verdict: 'helpful', reason: null },
        ],
      ]);
      // Another person's verdict is theirs.
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userB,
        verdict: 'duplicate',
        reason: null,
      });
      expect(
        (await listFeedback(w.store, w.orgId, id))?.map((f) => `${f.login}:${f.verdict}`).sort(),
      ).toEqual(['alice:helpful', 'bob:duplicate']);
    } finally {
      await w.store.destroy();
    }
  });

  it('the same verdict again changes and audits nothing', async () => {
    const w = await fresh();
    try {
      const id = await w.finding('fp-1');
      const first = await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'fixed',
        reason: 'in 3f2a',
      });
      const again = await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'fixed',
        reason: 'in 3f2a',
      });
      expect(again.changed).toBe(false);
      expect(again.feedback.id).toBe(first.feedback.id);
      expect(await audits(w)).toHaveLength(1);
      expect(await listFeedback(w.store, w.orgId, id)).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('"wrong" keeps the finding from coming back at that anchor, and a later "helpful" from the same person lifts it', async () => {
    const w = await fresh();
    try {
      const id = await w.finding('fp-1');
      await w.finding('fp-2');
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'wrong',
        reason: null,
      });
      expect([
        ...(await suppressedFingerprints(w.store, w.orgId, w.sessionId, ['fp-1', 'fp-2'])),
      ]).toEqual([['fp-1', 'wrong']]);
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'helpful',
        reason: null,
      });
      expect(
        (await suppressedFingerprints(w.store, w.orgId, w.sessionId, ['fp-1', 'fp-2'])).size,
      ).toBe(0);
      // "fixed" and "duplicate" are not a reason to hide a finding.
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'duplicate',
        reason: null,
      });
      expect((await suppressedFingerprints(w.store, w.orgId, w.sessionId, ['fp-1'])).size).toBe(0);
    } finally {
      await w.store.destroy();
    }
  });

  it('does not change the finding itself, and refuses one that does not exist', async () => {
    const w = await fresh();
    try {
      const id = await w.finding('fp-1');
      await recordFeedback(w.store, w.orgId, {
        findingId: id,
        userId: w.userA,
        verdict: 'fixed',
        reason: null,
      });
      expect(
        (
          await w.store
            .forOrg(w.orgId)
            .selectFrom('session_findings')
            .select('status')
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe('open');
      const missing = '00000000-0000-7000-8000-000000000000';
      await expect(
        recordFeedback(w.store, w.orgId, {
          findingId: missing,
          userId: w.userA,
          verdict: 'wrong',
          reason: null,
        }),
      ).rejects.toBeInstanceOf(FindingNotFoundError);
      expect(await listFeedback(w.store, w.orgId, missing)).toBeNull();
      // Only the `fixed` verdict is audited; the refused one left nothing.
      expect(await audits(w)).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });
});
