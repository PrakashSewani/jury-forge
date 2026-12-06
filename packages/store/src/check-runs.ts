// The Check Run row of a (session, head SHA) (WP 1-27; review-progress-and-completion §1 and §3).
// A row is claimed before the check exists on the host, so two workers cannot both create one; the
// claim of a worker that died is taken over after `CLAIM_STALE_MS`. Nothing here talks to the host.

import { sql } from 'kysely';
import { executorOf, type Store } from './store.ts';

/** A claim with no recorded check this old belongs to a worker that died. */
export const CLAIM_STALE_MS = 60_000;

export interface CheckRunRow {
  externalCheckRunId: number | null;
  lastPhase: string | null;
  lastViewHash: string | null;
  progressCommentId: number | null;
}

export type Claim =
  /** This caller owns creating the check (a new claim, or a stale one taken over). */
  | { kind: 'create' }
  /** The check exists; its id. */
  | { kind: 'have'; row: CheckRunRow & { externalCheckRunId: number } }
  /** Another worker is creating it right now. */
  | { kind: 'busy' };

const toRow = (r: {
  external_check_run_id: string | null;
  last_phase: string | null;
  last_view_hash: string | null;
  progress_comment_id: string | null;
}): CheckRunRow => ({
  externalCheckRunId: r.external_check_run_id === null ? null : Number(r.external_check_run_id),
  lastPhase: r.last_phase,
  lastViewHash: r.last_view_hash,
  progressCommentId: r.progress_comment_id === null ? null : Number(r.progress_comment_id),
});

export async function readCheckRun(
  store: Store,
  orgId: string,
  sessionId: string,
  headSha: string,
): Promise<CheckRunRow | null> {
  const row = await store
    .forOrg(orgId)
    .selectFrom('check_runs')
    .select(['external_check_run_id', 'last_phase', 'last_view_hash', 'progress_comment_id'])
    .where('session_id', '=', sessionId)
    .where('head_sha', '=', headSha)
    .executeTakeFirst();
  return row === undefined ? null : toRow(row as Parameters<typeof toRow>[0]);
}

/** Takes the right to create the check, or reports that it exists or is being created. */
export async function claimCheckRun(
  store: Store,
  orgId: string,
  sessionId: string,
  headSha: string,
): Promise<Claim> {
  const db = executorOf(store);
  const { rows } = await sql<{
    external_check_run_id: string | null;
    last_phase: string | null;
    last_view_hash: string | null;
    progress_comment_id: string | null;
    mine: boolean;
  }>`
    insert into check_runs (org_id, session_id, head_sha)
    values (${orgId}, ${sessionId}, ${headSha})
    on conflict (session_id, head_sha) do update set claimed_at = clock_timestamp()
      where check_runs.org_id = excluded.org_id
        and check_runs.external_check_run_id is null
        and check_runs.claimed_at < clock_timestamp() - ${CLAIM_STALE_MS} * interval '1 millisecond'
    returning external_check_run_id, last_phase, last_view_hash, progress_comment_id, true as mine`.execute(
    db,
  );
  if (rows[0] !== undefined) return { kind: 'create' };
  const existing = await readCheckRun(store, orgId, sessionId, headSha);
  if (existing === null) return { kind: 'busy' };
  if (existing.externalCheckRunId === null) return { kind: 'busy' };
  return { kind: 'have', row: { ...existing, externalCheckRunId: existing.externalCheckRunId } };
}

/** Records the host's id for the check this caller created or found. */
export async function recordCheckRunId(
  store: Store,
  orgId: string,
  sessionId: string,
  headSha: string,
  externalCheckRunId: number,
): Promise<void> {
  await store
    .forOrg(orgId)
    .update('check_runs', {
      external_check_run_id: String(externalCheckRunId),
      updated_at: new Date(),
    })
    .where('session_id', '=', sessionId)
    .where('head_sha', '=', headSha)
    .execute();
}

/** Records what the check now says, so saying it again can be skipped. */
export async function recordCheckView(
  store: Store,
  orgId: string,
  sessionId: string,
  headSha: string,
  phase: string,
  viewHash: string,
): Promise<void> {
  await store
    .forOrg(orgId)
    .update('check_runs', { last_phase: phase, last_view_hash: viewHash, updated_at: new Date() })
    .where('session_id', '=', sessionId)
    .where('head_sha', '=', headSha)
    .execute();
}

export async function recordProgressComment(
  store: Store,
  orgId: string,
  sessionId: string,
  headSha: string,
  commentId: number,
): Promise<void> {
  await store
    .forOrg(orgId)
    .update('check_runs', { progress_comment_id: String(commentId), updated_at: new Date() })
    .where('session_id', '=', sessionId)
    .where('head_sha', '=', headSha)
    .execute();
}
