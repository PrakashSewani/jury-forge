// The store's side of the conversation safety core (ADR-0024 section 2; WP 1-26): the counts the
// budgets read, and the record of a turn a budget stopped. The rules are in `domain` (`decideBudget`);
// this only counts and writes. A turn stopped by a budget is a row, so the hand-off message is said
// once and the stop is in the session's timeline.

import type { BudgetCounts, BudgetLimit } from '@jury-forge/domain';
import { sql } from 'kysely';
import { appendAudit } from './audit.ts';
import { executorOf, type Store } from './store.ts';

export const HOUR_MS = 60 * 60 * 1000;

export interface BudgetQuery {
  orgId: string;
  sessionId: string;
  generation: number;
  /** The thread the reply is in; null for a request that is not in a thread. */
  threadId: string | null;
  /** The login that started this turn; its hourly reply count is read. */
  actorLogin: string | null;
  now?: Date;
}

const STOP_REASON: Record<BudgetLimit, string> = {
  thread: 'thread_budget',
  session: 'session_budget',
  user: 'user_budget',
};

/** The counts `decideBudget` needs, read in one statement so they agree with each other. */
export async function readBudgetCounts(store: Store, q: BudgetQuery): Promise<BudgetCounts> {
  const now = q.now ?? new Date();
  const since = new Date(now.getTime() - HOUR_MS);
  const { rows } = await sql<{
    thread_replies: string;
    session_turns: string;
    user_turns: string;
    hand_thread: boolean;
    hand_session: boolean;
    hand_user: boolean;
  }>`
    with s as (
      select installation_id from pr_sessions where org_id = ${q.orgId} and id = ${q.sessionId}
    )
    select
      (select count(*) from session_messages m
        where m.org_id = ${q.orgId} and m.session_id = ${q.sessionId}
          and m.thread_id = ${q.threadId}::uuid and m.role = 'agent') as thread_replies,
      (select count(*) from session_turns t
        where t.org_id = ${q.orgId} and t.session_id = ${q.sessionId} and t.generation = ${q.generation}
          and t.status not in ('budget_stopped', 'superseded')) as session_turns,
      (select count(*) from session_turns t
        join pr_sessions p on p.org_id = t.org_id and p.id = t.session_id
        where t.org_id = ${q.orgId} and t.trigger = 'reply'
          and p.installation_id = (select installation_id from s)
          and lower(t.actor_login) = lower(${q.actorLogin}::text)
          and t.created_at > ${since} and t.status <> 'budget_stopped') as user_turns,
      exists (select 1 from session_turns t
        where t.org_id = ${q.orgId} and t.session_id = ${q.sessionId} and t.generation = ${q.generation}
          and t.thread_id = ${q.threadId}::uuid and t.stop_reason = ${STOP_REASON.thread}) as hand_thread,
      exists (select 1 from session_turns t
        where t.org_id = ${q.orgId} and t.session_id = ${q.sessionId} and t.generation = ${q.generation}
          and t.stop_reason = ${STOP_REASON.session}) as hand_session,
      exists (select 1 from session_turns t
        join pr_sessions p on p.org_id = t.org_id and p.id = t.session_id
        where t.org_id = ${q.orgId} and p.installation_id = (select installation_id from s)
          and lower(t.actor_login) = lower(${q.actorLogin}::text)
          and t.stop_reason = ${STOP_REASON.user} and t.created_at > ${since}) as hand_user
    from s`.execute(executorOf(store));
  const row = rows[0];
  if (row === undefined) throw new Error('The session does not exist.');
  return {
    threadAgentReplies: Number(row.thread_replies),
    sessionTurns: Number(row.session_turns),
    userReplyTurnsLastHour: Number(row.user_turns),
    handOffPosted: { thread: row.hand_thread, session: row.hand_session, user: row.hand_user },
  };
}

export interface BudgetStop {
  orgId: string;
  sessionId: string;
  generation: number;
  threadId: string | null;
  actorLogin: string | null;
  limit: BudgetLimit;
  trigger: 'reply' | 'check_run' | 'label' | 'ui';
}

/** Records the turn a budget stopped, and the audit row, in one transaction. Returns the turn's id. */
export async function recordBudgetStop(store: Store, stop: BudgetStop): Promise<string> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(stop.orgId);
    const turn = await scope
      .insertInto('session_turns', {
        session_id: stop.sessionId,
        generation: stop.generation,
        trigger: stop.trigger,
        intent: 'budget_stopped',
        status: 'budget_stopped',
        stop_reason: STOP_REASON[stop.limit],
        actor_login: stop.actorLogin,
        thread_id: stop.threadId,
        finished_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await appendAudit(scope, {
      actorType: 'system',
      action: 'turn.budget_stopped',
      targetType: 'session_turn',
      targetId: turn.id,
      after: { limit: stop.limit, generation: stop.generation, actor: stop.actorLogin },
      turnId: turn.id,
    });
    return turn.id;
  });
}

/**
 * The fingerprints, among those given, that this pull request's session already has a verdict on: a finding
 * with the fingerprint was `dismissed` (the human said it is wrong or will not be fixed), or someone marked one
 * `wrong`. Such a finding is not posted again; the receipt lists it as suppressed (ADR-0024 section 4).
 */
export async function suppressedFingerprints(
  store: Store,
  orgId: string,
  sessionId: string,
  fingerprints: readonly string[],
): Promise<Map<string, 'dismissed' | 'wrong'>> {
  const out = new Map<string, 'dismissed' | 'wrong'>();
  if (fingerprints.length === 0) return out;
  const scope = store.forOrg(orgId);
  const dismissed = await scope
    .selectFrom('session_findings')
    .select('fingerprint')
    .where('session_id', '=', sessionId)
    .where('fingerprint', 'in', [...fingerprints])
    .where('status', '=', 'dismissed')
    .execute();
  for (const row of dismissed) out.set(row.fingerprint, 'dismissed');
  const wrong = await scope
    .selectFrom('finding_feedback')
    .innerJoin('session_findings', (join) =>
      join
        .onRef('session_findings.id', '=', 'finding_feedback.finding_id')
        .onRef('session_findings.org_id', '=', 'finding_feedback.org_id'),
    )
    .select('session_findings.fingerprint as fingerprint')
    .where('session_findings.session_id', '=', sessionId)
    .where('session_findings.fingerprint', 'in', [...fingerprints])
    .where('finding_feedback.verdict', '=', 'wrong')
    .execute();
  for (const row of wrong) if (!out.has(row.fingerprint)) out.set(row.fingerprint, 'wrong');
  return out;
}
