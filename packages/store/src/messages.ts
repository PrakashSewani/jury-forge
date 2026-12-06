// Comments as versions (ADR-0024 section 3; WP 1-35). Every comment on a reviewed pull request is kept as
// context, whoever wrote it (a stranger's comment is context and never a turn: section 1); each body it has
// had is a version identified by its hash; and a turn marks the version it answered. The words are untrusted
// data, stored as such, capped, and never read as an instruction by anything here.

import type { AnswerDecision } from '@jury-forge/domain';
import { bodyHash, decideAnswer, INBOUND_COMMENT_MAX_CHARS, mentionsApp } from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import type { Store } from './store.ts';

export interface ObserveMessage {
  sessionId: string;
  /** The host's id of the comment. */
  githubCommentId: number;
  authorLogin: string;
  /** `agent` for the App's own comments; `user` for everyone else's. */
  role: 'user' | 'agent';
  body: string;
  /** The thread the comment is in, when it is one of ours. */
  threadId?: string | null;
  at?: Date;
}

export interface ObservedMessage {
  messageId: string;
  versionId: string;
  bodyHash: string;
  /** 1 for the first body, 2 for the first edit, and so on. */
  ordinal: number;
  /** This body had not been seen for this comment before. */
  isNew: boolean;
}

export class MessageStoreError extends Error {
  override name = 'MessageStoreError';
}

/** The session of a pull request, by the host's ids; null when no review has made one. */
export async function findSession(
  store: Store,
  orgId: string,
  input: { installationExternalId: number; repositoryExternalId: number; prNumber: number },
): Promise<{ sessionId: string; generation: number } | null> {
  const row = await store
    .forOrg(orgId)
    .selectFrom('pr_sessions')
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'pr_sessions.installation_id')
        .onRef('installations.org_id', '=', 'pr_sessions.org_id'),
    )
    .innerJoin('repositories', (join) =>
      join
        .onRef('repositories.id', '=', 'pr_sessions.repository_id')
        .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
    )
    .select(['pr_sessions.id as id', 'pr_sessions.generation as generation'])
    .where('installations.external_id', '=', String(input.installationExternalId))
    .where('repositories.external_id', '=', String(input.repositoryExternalId))
    .where('pr_sessions.pr_number', '=', input.prNumber)
    .executeTakeFirst();
  return row === undefined ? null : { sessionId: row.id, generation: row.generation };
}

/** The thread one of our findings' comments started, from the host's id of that comment or of a reply to it. */
export async function threadOfComment(
  store: Store,
  orgId: string,
  sessionId: string,
  commentId: number,
): Promise<string | null> {
  const row = await store
    .forOrg(orgId)
    .selectFrom('session_findings')
    .select('thread_id')
    .where('session_id', '=', sessionId)
    .where('external_id', '=', String(commentId))
    .executeTakeFirst();
  return row?.thread_id ?? null;
}

/**
 * Keeps a comment and the body it has now. The first sight of a comment creates it and its first version; the
 * same body again (a redelivery) changes nothing; a different body is a new version, and the older ones stay.
 */
export async function observeMessage(
  store: Store,
  orgId: string,
  input: ObserveMessage,
): Promise<ObservedMessage> {
  const body = input.body.slice(0, INBOUND_COMMENT_MAX_CHARS);
  const hash = bodyHash(body);
  const find = (tx: Store) =>
    tx
      .forOrg(orgId)
      .selectFrom('session_messages')
      .select('id')
      .where('session_id', '=', input.sessionId)
      .where('github_comment_id', '=', String(input.githubCommentId))
      .executeTakeFirst();
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    let message = await find(tx);
    if (message === undefined) {
      message = await scope
        .insertInto('session_messages', {
          session_id: input.sessionId,
          thread_id: input.threadId ?? null,
          role: input.role,
          github_comment_id: String(input.githubCommentId),
          author_login: input.authorLogin,
          ...(input.at === undefined ? {} : { created_at: input.at }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    }
    const versions = await scope
      .selectFrom('message_versions')
      .select(['id', 'body_hash'])
      .where('session_message_id', '=', message.id)
      .orderBy('observed_at')
      .orderBy('id')
      .execute();
    const same = versions.find((v) => v.body_hash === hash);
    if (same !== undefined) {
      return {
        messageId: message.id,
        versionId: same.id,
        bodyHash: hash,
        ordinal: versions.indexOf(same) + 1,
        isNew: false,
      };
    }
    const inserted = await scope
      .insertInto('message_versions', {
        session_message_id: message.id,
        body_hash: hash,
        body,
        ...(input.at === undefined ? {} : { observed_at: input.at }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      messageId: message.id,
      versionId: inserted.id,
      bodyHash: hash,
      ordinal: versions.length + 1,
      isNew: true,
    };
  });
}

export interface VersionRow {
  id: string;
  ordinal: number;
  bodyHash: string;
  body: string;
  observedAt: Date;
  answeredByTurnId: string | null;
}

/** Every body a comment has had, oldest first. */
export async function listVersions(
  store: Store,
  orgId: string,
  messageId: string,
): Promise<VersionRow[]> {
  const rows = await store
    .forOrg(orgId)
    .selectFrom('message_versions')
    .select(['id', 'body_hash', 'body', 'observed_at', 'answered_by_turn_id'])
    .where('session_message_id', '=', messageId)
    .orderBy('observed_at')
    .orderBy('id')
    .execute();
  return rows.map((r, i) => ({
    id: r.id,
    ordinal: i + 1,
    bodyHash: r.body_hash,
    body: r.body,
    observedAt: r.observed_at as Date,
    answeredByTurnId: r.answered_by_turn_id,
  }));
}

/**
 * Records that a turn answered this version. A version is answered once: returns false when a turn already
 * had, and the first answer stays. The body the turn read is the one stored for this version, never a later one.
 */
export async function markVersionAnswered(
  store: Store,
  orgId: string,
  versionId: string,
  turnId: string,
): Promise<boolean> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const updated = await scope
      .update('message_versions', { answered_by_turn_id: turnId })
      .where('id', '=', versionId)
      .where('answered_by_turn_id', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (updated === undefined) return false;
    await appendAudit(scope, {
      actorType: 'system',
      action: 'message.answered',
      targetType: 'message_version',
      targetId: versionId,
      turnId,
    });
    return true;
  });
}

/** Whether a version should be answered now: the stored facts, then the rule (`decideAnswer`). */
export async function decideForVersion(
  store: Store,
  orgId: string,
  versionId: string,
  appSlug: string,
): Promise<AnswerDecision> {
  const scope = store.forOrg(orgId);
  const version = await scope
    .selectFrom('message_versions')
    .select(['session_message_id', 'body', 'answered_by_turn_id'])
    .where('id', '=', versionId)
    .executeTakeFirst();
  if (version === undefined) throw new MessageStoreError('The version does not exist.');
  const message = await scope
    .selectFrom('session_messages')
    .select(['session_id', 'thread_id', 'created_at'])
    .where('id', '=', version.session_message_id)
    .executeTakeFirstOrThrow();
  const all = await scope
    .selectFrom('message_versions')
    .select('id')
    .where('session_message_id', '=', version.session_message_id)
    .orderBy('observed_at')
    .orderBy('id')
    .execute();
  // The thread is waiting when no agent message in it (or, for a comment outside any thread, in the session)
  // came after this comment.
  const later = await scope
    .selectFrom('session_messages')
    .select('id')
    .where('session_id', '=', message.session_id)
    .where('role', '=', 'agent')
    .where('created_at', '>', message.created_at)
    .where(
      message.thread_id === null ? 'thread_id' : 'thread_id',
      message.thread_id === null ? 'is' : '=',
      message.thread_id,
    )
    .limit(1)
    .executeTakeFirst();
  return decideAnswer({
    answered: version.answered_by_turn_id !== null,
    first: all[0]?.id === versionId,
    mentionsApp: mentionsApp(version.body, appSlug),
    threadWaiting: later === undefined,
  });
}
