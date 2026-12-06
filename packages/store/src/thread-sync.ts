// Thread sync (WP 1-37; ADR-0024 section 6; agentic-review-sessions §5). In `suggest` mode a person resolves
// a thread on the host; this reads that back into the finding it holds, and the reverse (an unresolved thread
// reopens a finding a person had resolved). Idempotent: a finding already in the state the thread implies is
// untouched, and each change is audited in the same transaction. The product never resolves anything here.

import { type SyncAction, threadSyncAction } from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import type { Store } from './store.ts';

export interface ThreadState {
  /** The fingerprint the thread's first comment names (its hidden marker). */
  fingerprint: string;
  isResolved: boolean;
  /** The host's thread id, kept on the finding's thread row. */
  threadExternalId: string;
}

export interface SyncResult {
  resolved: number;
  reopened: number;
  unchanged: number;
  unknown: number;
}

export async function syncFindingThreads(
  store: Store,
  orgId: string,
  sessionId: string,
  threads: readonly ThreadState[],
): Promise<SyncResult> {
  const result: SyncResult = { resolved: 0, reopened: 0, unchanged: 0, unknown: 0 };
  for (const thread of threads) {
    await store.transaction(async (tx) => {
      const scope = tx.forOrg(orgId);
      // A fingerprint can name more than one row over a session's life; the newest standing one is the finding.
      const rows = await scope
        .selectFrom('session_findings')
        .select(['id', 'status', 'turn_id'])
        .where('session_id', '=', sessionId)
        .where('fingerprint', '=', thread.fingerprint)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      const finding = rows[0];
      if (finding === undefined) {
        result.unknown += 1;
        return;
      }
      const action: SyncAction = threadSyncAction(finding.status, thread.isResolved);
      if (action === null) {
        result.unchanged += 1;
        return;
      }
      const status = action === 'resolve' ? 'resolved' : 'reopened';
      await scope
        .update('session_findings', { status, updated_at: new Date() })
        .where('id', '=', finding.id)
        .execute();
      await appendAudit(scope, {
        actorType: 'system',
        action: action === 'resolve' ? 'finding.resolved_on_host' : 'finding.reopened_on_host',
        targetType: 'session_finding',
        targetId: finding.id,
        before: { status: finding.status },
        after: { status },
      });
      if (action === 'resolve') result.resolved += 1;
      else result.reopened += 1;
    });
  }
  return result;
}

/** The statuses whose finding still depends on its thread: standing, or resolved by a person (which a reopen undoes). */
const SYNCED_STATUSES = ['open', 'fix_candidate', 'addressed', 'reopened', 'resolved'];

/** Sessions that hold a finding thread sync can still change, most recently touched first, at most `limit`. */
export async function listSessionsToSync(
  store: Store,
  orgId: string,
  limit: number,
): Promise<string[]> {
  const rows = await store
    .forOrg(orgId)
    .selectFrom('session_findings')
    .innerJoin('pr_sessions', (join) =>
      join
        .onRef('pr_sessions.id', '=', 'session_findings.session_id')
        .onRef('pr_sessions.org_id', '=', 'session_findings.org_id'),
    )
    .select('session_findings.session_id as session_id')
    .where('session_findings.status', 'in', SYNCED_STATUSES)
    .where('pr_sessions.state', '!=', 'archived')
    .groupBy('session_findings.session_id')
    .orderBy((eb) => eb.fn.max('session_findings.updated_at'), 'desc')
    .limit(limit)
    .execute();
  return rows.map((r) => r.session_id);
}
