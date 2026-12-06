// WP 1-35: comments as versions against a real PostgreSQL 17 (ADR-0024 section 3).
import { bodyHash } from '@jury-forge/domain';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  decideForVersion,
  findSession,
  listVersions,
  markVersionAnswered,
  observeMessage,
  threadOfComment,
} from './messages.ts';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh() {
  const name = `wp135_${++databases}`;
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
  const store: Store = createStore({ databaseUrl: url.toString(), maxConnections: 8 });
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
      external_id: '4242',
      full_name: 'acme/orders',
      private: true,
      default_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const session = await scope
    .insertInto('pr_sessions', {
      installation_id: installation.id,
      repository_id: repository.id,
      pr_number: 7,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const thread = await scope
    .insertInto('session_threads', {
      session_id: session.id,
      github_thread_id: 'PRRT_1',
      created_by: 'agent',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const turn = await scope
    .insertInto('session_turns', {
      session_id: session.id,
      generation: 0,
      trigger: 'reply',
      status: 'completed',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { store, orgId, sessionId: session.id, threadId: thread.id, turnId: turn.id };
}

const user = (
  w: Awaited<ReturnType<typeof fresh>>,
  id: number,
  body: string,
  over: Record<string, unknown> = {},
) =>
  observeMessage(w.store, w.orgId, {
    sessionId: w.sessionId,
    githubCommentId: id,
    authorLogin: 'maintainer',
    role: 'user',
    body,
    ...over,
  });

describe.runIf(runtime)('comments as versions (WP 1-35)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('keeps a comment and its first body as version 1, identified by the hash of what it said', async () => {
    const w = await fresh();
    try {
      const seen = await user(w, 900, 'Is this safe?');
      expect(seen).toMatchObject({ ordinal: 1, isNew: true, bodyHash: bodyHash('Is this safe?') });
      const versions = await listVersions(w.store, w.orgId, seen.messageId);
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({
        ordinal: 1,
        body: 'Is this safe?',
        answeredByTurnId: null,
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('AN EDIT AFTER THE READ CREATES A NEW VERSION, and the version the turn read is kept as it was', async () => {
    const w = await fresh();
    try {
      const first = await user(w, 900, 'Is this safe?');
      // A turn reads version 1 and answers it.
      expect(await markVersionAnswered(w.store, w.orgId, first.versionId, w.turnId)).toBe(true);
      // The author then edits the comment.
      const edited = await user(w, 900, 'Is this safe? @jury-forge, I changed the tenant check.');
      expect(edited).toMatchObject({ ordinal: 2, isNew: true, messageId: first.messageId });
      expect(edited.versionId).not.toBe(first.versionId);
      const versions = await listVersions(w.store, w.orgId, first.messageId);
      expect(versions.map((v) => [v.ordinal, v.body, v.answeredByTurnId])).toEqual([
        [1, 'Is this safe?', w.turnId],
        [2, 'Is this safe? @jury-forge, I changed the tenant check.', null],
      ]);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_messages').select('id').execute(),
      ).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('a redelivery or an edit that leaves the words as they were is not a new version', async () => {
    const w = await fresh();
    try {
      const a = await user(w, 900, 'Same words.');
      const b = await user(w, 900, 'Same words.');
      expect(b).toMatchObject({ isNew: false, versionId: a.versionId, ordinal: 1 });
      await user(w, 900, 'Other words.');
      // Back to the first words: that version already exists, so it is not made again.
      const c = await user(w, 900, 'Same words.');
      expect(c).toMatchObject({ isNew: false, versionId: a.versionId, ordinal: 1 });
      expect(await listVersions(w.store, w.orgId, a.messageId)).toHaveLength(2);
    } finally {
      await w.store.destroy();
    }
  });

  it('a version is answered once, and the first answer stays', async () => {
    const w = await fresh();
    try {
      const v = await user(w, 900, 'Question.');
      const other = await w.store
        .forOrg(w.orgId)
        .insertInto('session_turns', {
          session_id: w.sessionId,
          generation: 0,
          trigger: 'reply',
          status: 'completed',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      expect(await markVersionAnswered(w.store, w.orgId, v.versionId, w.turnId)).toBe(true);
      expect(await markVersionAnswered(w.store, w.orgId, v.versionId, other.id)).toBe(false);
      expect((await listVersions(w.store, w.orgId, v.messageId))[0]?.answeredByTurnId).toBe(
        w.turnId,
      );
      expect(
        await w.store
          .forOrg(w.orgId)
          .selectFrom('audit_events')
          .select('id')
          .where('action', '=', 'message.answered')
          .execute(),
      ).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('says whether to answer: the first version yes, an edit only with a mention or a waiting thread, an answered one never', async () => {
    const w = await fresh();
    try {
      const v1 = await user(w, 900, 'Please check this.');
      expect(await decideForVersion(w.store, w.orgId, v1.versionId, 'jury-forge')).toBe('answer');
      await markVersionAnswered(w.store, w.orgId, v1.versionId, w.turnId);
      expect(await decideForVersion(w.store, w.orgId, v1.versionId, 'jury-forge')).toBe(
        'already_answered',
      );

      // The agent has replied since: the thread is no longer waiting, so a typo fix is not answered.
      await observeMessage(w.store, w.orgId, {
        sessionId: w.sessionId,
        githubCommentId: 901,
        authorLogin: 'jury-forge[bot]',
        role: 'agent',
        body: 'It is safe.',
      });
      const typo = await user(w, 900, 'Please check this!');
      expect(typo.ordinal).toBe(2);
      expect(await decideForVersion(w.store, w.orgId, typo.versionId, 'jury-forge')).toBe(
        'edit_without_mention',
      );
      // Mentioning the App in the edit asks again.
      const asks = await user(w, 900, 'Please check this, @jury-forge, I fixed it.');
      expect(await decideForVersion(w.store, w.orgId, asks.versionId, 'jury-forge')).toBe('answer');

      // A comment the agent never replied after: still waiting, so an edit is answered.
      const waiting = await user(w, 950, 'Unanswered.');
      await new Promise((r) => setTimeout(r, 5));
      const editedWaiting = await user(w, 950, 'Unanswered, reworded.');
      expect(editedWaiting.ordinal).toBe(2);
      expect(await decideForVersion(w.store, w.orgId, editedWaiting.versionId, 'jury-forge')).toBe(
        'answer',
      );
      expect(waiting.messageId).toBe(editedWaiting.messageId);
    } finally {
      await w.store.destroy();
    }
  });

  it('finds the session of a pull request by the host’s ids, and the thread a comment of ours started', async () => {
    const w = await fresh();
    try {
      expect(
        await findSession(w.store, w.orgId, {
          installationExternalId: 11,
          repositoryExternalId: 4242,
          prNumber: 7,
        }),
      ).toMatchObject({ sessionId: w.sessionId, generation: 0 });
      expect(
        await findSession(w.store, w.orgId, {
          installationExternalId: 11,
          repositoryExternalId: 4242,
          prNumber: 8,
        }),
      ).toBeNull();
      expect(
        await findSession(w.store, w.orgId, {
          installationExternalId: 12,
          repositoryExternalId: 4242,
          prNumber: 7,
        }),
      ).toBeNull();
      const version = await w.store
        .forOrg(w.orgId)
        .insertInto('reviewer_versions', {
          reviewer_id: (
            await w.store
              .forOrg(w.orgId)
              .insertInto('reviewers', { slug: 'c', name: 'C', role: 'correctness' })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id,
          version: 1,
          prompt_hash: 'h',
          model_role: 'reasoning',
          content_hash: 'c',
          activated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await w.store
        .forOrg(w.orgId)
        .insertInto('session_findings', {
          session_id: w.sessionId,
          turn_id: w.turnId,
          reviewer_version_id: version.id,
          thread_id: w.threadId,
          fingerprint: 'fp',
          category: 'correctness',
          severity: 'high',
          file: 'a.ts',
          line: 1,
          external_id: '4001',
        } as never)
        .execute();
      expect(await threadOfComment(w.store, w.orgId, w.sessionId, 4001)).toBe(w.threadId);
      expect(await threadOfComment(w.store, w.orgId, w.sessionId, 4002)).toBeNull();
      // A reply in that thread is stored in it.
      const reply = await user(w, 4010, 'Why?', {
        threadId: await threadOfComment(w.store, w.orgId, w.sessionId, 4001),
      });
      const row = await w.store
        .forOrg(w.orgId)
        .selectFrom('session_messages')
        .select('thread_id')
        .where('id', '=', reply.messageId)
        .executeTakeFirstOrThrow();
      expect(row.thread_id).toBe(w.threadId);
    } finally {
      await w.store.destroy();
    }
  });

  it('keeps no more than the first 20,000 characters of a body', async () => {
    const w = await fresh();
    try {
      const v = await user(w, 900, 'y'.repeat(50_000));
      expect((await listVersions(w.store, w.orgId, v.messageId))[0]?.body).toHaveLength(20_000);
    } finally {
      await w.store.destroy();
    }
  });
});
