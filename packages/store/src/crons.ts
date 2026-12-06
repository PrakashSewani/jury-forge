// What the cron jobs read and write (WP 1-28 and 1-28a; job-pipeline.md, "Scheduled work"): the
// repositories the reconciler walks, whether a commit's review request was already handled, the
// stuck-turn sweep, and the repeat-refusal check that keeps a refused request from being audited every
// ten minutes. Each is small on purpose: the rules are in `apps/server`.

import { sql } from 'kysely';
import { appendAudit } from './audit.ts';
import { executorOf, type Store } from './store.ts';

export interface ActiveRepository {
  installationId: string;
  installationExternalId: number;
  repositoryId: string;
  repositoryExternalId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
}

/** Every repository of an active installation: the reconciler's walk. */
export async function listActiveRepositories(
  store: Store,
  orgId: string,
): Promise<ActiveRepository[]> {
  const rows = await store
    .forOrg(orgId)
    .selectFrom('repositories')
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'repositories.installation_id')
        .onRef('installations.org_id', '=', 'repositories.org_id'),
    )
    .select([
      'installations.id as installation_id',
      'installations.external_id as installation_external_id',
      'repositories.id as repository_id',
      'repositories.external_id as repository_external_id',
      'repositories.full_name as full_name',
      'repositories.private as private',
      'repositories.default_branch as default_branch',
    ])
    .where('installations.status', '=', 'active')
    .orderBy('repositories.full_name')
    .execute();
  return rows.map((r) => ({
    installationId: r.installation_id,
    installationExternalId: Number(r.installation_external_id),
    repositoryId: r.repository_id,
    repositoryExternalId: Number(r.repository_external_id),
    fullName: r.full_name,
    private: r.private,
    defaultBranch: r.default_branch,
  }));
}

/**
 * True when this commit of this pull request already had its review request handled: a turn exists for
 * the commit, or a Check Run row does (a fallback makes a Check Run and no turn). The reconciler skips
 * these, so it recovers what was missed and never repeats what was not.
 */
export async function hasHandledHead(
  store: Store,
  orgId: string,
  input: { installationId: string; repositoryId: string; prNumber: number; headSha: string },
): Promise<boolean> {
  const { rows } = await sql<{ handled: boolean }>`
    select exists (
      select 1 from pr_sessions s
      where s.org_id = ${orgId} and s.installation_id = ${input.installationId}
        and s.repository_id = ${input.repositoryId} and s.pr_number = ${input.prNumber}
        and (
          exists (select 1 from check_runs c
                  where c.org_id = s.org_id and c.session_id = s.id and c.head_sha = ${input.headSha})
          or exists (select 1 from session_turns t
                     where t.org_id = s.org_id and t.session_id = s.id
                       and t.config_snapshot->>'head_sha' = ${input.headSha})
        )
    ) as handled`.execute(executorOf(store));
  return rows[0]?.handled === true;
}

/** True when a request with this delivery id was already refused (and audited). */
export async function hasRefusal(
  store: Store,
  orgId: string,
  deliveryId: string,
): Promise<boolean> {
  const { rows } = await sql<{ refused: boolean }>`
    select exists (
      select 1 from audit_events
      where org_id = ${orgId} and action = 'trigger.refused' and after->>'delivery' = ${deliveryId}
    ) as refused`.execute(executorOf(store));
  return rows[0]?.refused === true;
}

export interface StuckTurn {
  turnId: string;
  sessionId: string;
  generation: number;
  trigger: string;
  headSha: string | null;
  startedAt: Date;
}

/**
 * Fails every turn that has been `running` longer than the threshold (`stuck`), with an audit row each,
 * in one transaction. Returns them so the caller can complete their Check Runs.
 */
export async function failStuckTurns(
  store: Store,
  orgId: string,
  input: { thresholdMs: number; now?: Date },
): Promise<StuckTurn[]> {
  const now = input.now ?? new Date();
  const cutoff = new Date(now.getTime() - input.thresholdMs);
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const rows = await scope
      .update('session_turns', { status: 'failed', stop_reason: 'stuck', finished_at: now })
      .where('status', '=', 'running')
      .where('started_at', '<', cutoff)
      .returning(['id', 'session_id', 'generation', 'trigger', 'config_snapshot', 'started_at'])
      .execute();
    for (const row of rows) {
      await appendAudit(scope, {
        actorType: 'system',
        action: 'turn.stuck',
        targetType: 'session_turn',
        targetId: row.id,
        turnId: row.id,
        after: { stop_reason: 'stuck', threshold_ms: input.thresholdMs },
      });
    }
    return rows.map((row) => ({
      turnId: row.id,
      sessionId: row.session_id,
      generation: row.generation,
      trigger: row.trigger,
      headSha: (row.config_snapshot as { head_sha?: string | null } | null)?.head_sha ?? null,
      startedAt: row.started_at as Date,
    }));
  });
}

export interface ReportTarget {
  installationExternalId: number;
  installationId: string;
  fullName: string;
  prNumber: number;
  generation: number;
}

/** Where a session's pull request is, for reporting on it from a job that has only the session. */
export async function readReportTarget(
  store: Store,
  orgId: string,
  sessionId: string,
): Promise<ReportTarget | null> {
  const row = await store
    .forOrg(orgId)
    .selectFrom('pr_sessions')
    .innerJoin('repositories', (join) =>
      join
        .onRef('repositories.id', '=', 'pr_sessions.repository_id')
        .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
    )
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'pr_sessions.installation_id')
        .onRef('installations.org_id', '=', 'pr_sessions.org_id'),
    )
    .select([
      'installations.id as installation_id',
      'installations.external_id as installation_external_id',
      'repositories.full_name as full_name',
      'pr_sessions.pr_number as pr_number',
      'pr_sessions.generation as generation',
    ])
    .where('pr_sessions.id', '=', sessionId)
    .executeTakeFirst();
  return row === undefined
    ? null
    : {
        installationId: row.installation_id,
        installationExternalId: Number(row.installation_external_id),
        fullName: row.full_name,
        prNumber: row.pr_number,
        generation: row.generation,
      };
}
