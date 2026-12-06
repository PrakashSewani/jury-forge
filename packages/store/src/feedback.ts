// Feedback on a finding (WP 1-38; ai-pipeline.md §15; data-model `finding_feedback`). A person's verdict is one row
// per person and finding: a new verdict replaces their last one (the audit log keeps both), so "wrong" and then
// "helpful" leaves "helpful", and suppression, which reads `wrong`, follows it. A mutation and its audit row share a
// transaction. Voting the same thing again changes and audits nothing.

import type { FeedbackVerdict } from '@jury-forge/contracts';
import { appendAudit } from './audit.ts';
import type { Store } from './store.ts';

export class FindingNotFoundError extends Error {
  override name = 'FindingNotFoundError';
  constructor() {
    super('No such finding.');
  }
}

export interface FeedbackInput {
  findingId: string;
  userId: string;
  verdict: FeedbackVerdict;
  reason: string | null;
  requestId?: string | null;
  ip?: string | null;
}

export interface FeedbackView {
  id: string;
  findingId: string;
  verdict: FeedbackVerdict;
  reason: string | null;
  source: 'button' | 'reaction';
  /** The person's GitHub login, from the user row or the reaction's author. */
  login: string | null;
  createdAt: Date;
}

export async function recordFeedback(
  store: Store,
  orgId: string,
  input: FeedbackInput,
): Promise<{ feedback: FeedbackView; changed: boolean }> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const finding = await scope
      .selectFrom('session_findings')
      .select(['id', 'session_id'])
      .where('id', '=', input.findingId)
      .executeTakeFirst();
    if (finding === undefined) throw new FindingNotFoundError();
    const user = await tx.instance
      .selectFrom('users')
      .select('login')
      .where('id', '=', input.userId)
      .executeTakeFirst();
    const previous = await scope
      .selectFrom('finding_feedback')
      .selectAll()
      .where('finding_id', '=', input.findingId)
      .where('user_id', '=', input.userId)
      .where('source', '=', 'button')
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (
      previous !== undefined &&
      previous.verdict === input.verdict &&
      previous.reason === input.reason
    ) {
      return {
        feedback: viewOf(previous, user?.login ?? null),
        changed: false,
      };
    }
    if (previous !== undefined) {
      await scope.deleteFrom('finding_feedback').where('id', '=', previous.id).execute();
    }
    const row = await scope
      .insertInto('finding_feedback', {
        finding_id: input.findingId,
        user_id: input.userId,
        source: 'button',
        verdict: input.verdict,
        reason: input.reason,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendAudit(scope, {
      actorType: 'user',
      actorId: input.userId,
      action: 'finding.feedback',
      targetType: 'session_finding',
      targetId: input.findingId,
      before:
        previous === undefined ? null : { verdict: previous.verdict, reason: previous.reason },
      after: { verdict: input.verdict, reason: input.reason },
      requestId: input.requestId ?? null,
      ip: input.ip ?? null,
    });
    return { feedback: viewOf(row, user?.login ?? null), changed: true };
  });
}

/** Every verdict on a finding, newest first; null when the finding does not exist. */
export async function listFeedback(
  store: Store,
  orgId: string,
  findingId: string,
): Promise<FeedbackView[] | null> {
  const scope = store.forOrg(orgId);
  const finding = await scope
    .selectFrom('session_findings')
    .select('id')
    .where('id', '=', findingId)
    .executeTakeFirst();
  if (finding === undefined) return null;
  const rows = await scope
    .selectFrom('finding_feedback')
    .selectAll()
    .where('finding_id', '=', findingId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const userIds = [...new Set(rows.flatMap((r) => (r.user_id === null ? [] : [r.user_id])))];
  const logins = new Map<string, string>();
  if (userIds.length > 0) {
    for (const u of await store.instance
      .selectFrom('users')
      .select(['id', 'login'])
      .where('id', 'in', userIds)
      .execute()) {
      logins.set(u.id, u.login);
    }
  }
  return rows.map((r) => viewOf(r, r.user_id === null ? null : (logins.get(r.user_id) ?? null)));
}

function viewOf(
  row: {
    id: string;
    finding_id: string;
    verdict: string;
    reason: string | null;
    source: string;
    author_login: string | null;
    created_at: Date;
  },
  userLogin: string | null,
): FeedbackView {
  return {
    id: row.id,
    findingId: row.finding_id,
    verdict: row.verdict as FeedbackVerdict,
    reason: row.reason,
    source: row.source as 'button' | 'reaction',
    login: userLogin ?? row.author_login,
    createdAt: row.created_at,
  };
}
