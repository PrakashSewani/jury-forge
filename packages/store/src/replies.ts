// The store's side of a reply turn (agentic-review-sessions §4; ADR-0024; WP 1-36): the thread a reply belongs to,
// the one queued turn that answers a burst of replies, and the record of what the agent posted. Nothing here
// decides who may start a turn (the safety core) or what is said (the pipeline).

import type { RecordReplyInput } from '@jury-forge/contracts';
import { appendAudit } from './audit.ts';
import { markVersionAnswered, observeMessage } from './messages.ts';
import type { Store } from './store.ts';

/**
 * The thread of one of our findings, made the first time anyone replies in it. `commentId` is the host's id of
 * the inline comment the finding was posted as. Null when no finding of the session has that comment.
 */
export async function ensureThreadForComment(
  store: Store,
  orgId: string,
  sessionId: string,
  commentId: number,
): Promise<{ threadId: string; findingId: string } | null> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const finding = await scope
      .selectFrom('session_findings')
      .select(['id', 'thread_id', 'file', 'line', 'reviewer_version_id'])
      .where('session_id', '=', sessionId)
      .where('external_id', '=', String(commentId))
      .executeTakeFirst();
    if (finding === undefined) return null;
    if (finding.thread_id !== null) return { threadId: finding.thread_id, findingId: finding.id };
    const owner = await scope
      .selectFrom('reviewer_versions')
      .select('reviewer_id')
      .where('id', '=', finding.reviewer_version_id)
      .executeTakeFirst();
    const thread = await scope
      .insertInto('session_threads', {
        session_id: sessionId,
        file: finding.file,
        line: finding.line,
        created_by: 'agent',
        owner_reviewer_id: owner?.reviewer_id ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await scope
      .update('session_findings', { thread_id: thread.id, updated_at: new Date() })
      .where('id', '=', finding.id)
      .execute();
    return { threadId: thread.id, findingId: finding.id };
  });
}

/**
 * The turn that will answer the replies waiting in a thread: the queued one if there is one (a burst of replies is
 * one turn, counted once against the budgets), else a new one. `threadId` null is a comment outside any thread.
 */
export async function upsertReplyTurn(
  store: Store,
  orgId: string,
  input: { sessionId: string; generation: number; threadId: string | null; actorLogin: string },
): Promise<{ turnId: string; created: boolean }> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const base = scope
      .selectFrom('session_turns')
      .select('id')
      .where('session_id', '=', input.sessionId)
      .where('generation', '=', input.generation)
      .where('trigger', '=', 'reply')
      .where('status', '=', 'queued');
    const queued = await (input.threadId === null
      ? base.where('thread_id', 'is', null)
      : base.where('thread_id', '=', input.threadId)
    ).executeTakeFirst();
    if (queued !== undefined) return { turnId: queued.id, created: false };
    const turn = await scope
      .insertInto('session_turns', {
        session_id: input.sessionId,
        generation: input.generation,
        trigger: 'reply',
        intent: 'reply',
        actor_login: input.actorLogin,
        thread_id: input.threadId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { turnId: turn.id, created: true };
  });
}

/**
 * Records a reply the agent posted: its own message in the thread, and each version it answered marked answered.
 * Idempotent for a turn (a retry records the same message and finds the versions already marked).
 */
export async function recordPostedReply(
  store: Store,
  orgId: string,
  input: RecordReplyInput,
): Promise<void> {
  await observeMessage(store, orgId, {
    sessionId: input.sessionId,
    githubCommentId: input.commentId,
    authorLogin: input.authorLogin,
    role: 'agent',
    body: input.body,
    threadId: input.threadId,
  });
  let marked = 0;
  for (const versionId of input.versionIds) {
    if (await markVersionAnswered(store, orgId, versionId, input.turnId)) marked += 1;
  }
  if (marked > 0) {
    await appendAudit(store.forOrg(orgId), {
      actorType: 'system',
      action: 'reply.posted',
      targetType: 'session_turn',
      targetId: input.turnId,
      turnId: input.turnId,
      after: { versions: input.versionIds.length, comment_id: input.commentId },
    });
  }
}
