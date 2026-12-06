// Read-only facts for `doctor` (operations.md §7; WP 1-17b): the worker pools and the queue's lag
// from graphile-worker's tables and `worker_heartbeats`, and when setup began. Nothing here writes.

import { sql } from 'kysely';
import { instanceOrgId } from './origin.ts';
import { executorOf, type Store } from './store.ts';

/** A job is overdue when it should have started more than this long ago and nothing holds it. */
export const OVERDUE_AFTER_SECONDS = 300;
/** A pool is silent when its heartbeat is older than this (ADR-0037: the sweep fences at 2 min). */
export const POOL_SILENT_AFTER_SECONDS = 120;

export interface WorkerPoolStatus {
  poolId: string;
  host: string | null;
  startedAt: Date;
  lastSeenAt: Date;
  /** Set when the stuck-turn sweep fenced the pool (ADR-0037). */
  releasedAt: Date | null;
  secondsSilent: number;
}

export interface QueueStatus {
  /** Pools that have not been released, newest heartbeat first. */
  pools: WorkerPoolStatus[];
  /** Jobs due more than OVERDUE_AFTER_SECONDS ago that no worker holds. */
  overdueJobs: number;
  oldestOverdueSeconds: number | null;
  /** Jobs that ran out of attempts (`attempts >= max_attempts`), left as permanently failed. */
  failedJobs: number;
  /** Jobs a worker holds. */
  lockedJobs: number;
}

export async function readQueueStatus(store: Store): Promise<QueueStatus> {
  const db = executorOf(store);
  const pools = await sql<{
    pool_id: string;
    host: string | null;
    started_at: Date;
    last_seen_at: Date;
    released_at: Date | null;
    silent: number;
  }>`
    select pool_id, host, started_at, last_seen_at, released_at,
           extract(epoch from (clock_timestamp() - last_seen_at))::float8 as silent
    from worker_heartbeats
    where released_at is null
    order by last_seen_at desc
  `.execute(db);
  const jobs = await sql<{
    overdue: number;
    oldest: number | null;
    failed: number;
    locked: number;
  }>`
    select
      count(*) filter (
        where locked_by is null and attempts < max_attempts
          and run_at < clock_timestamp() - make_interval(secs => ${OVERDUE_AFTER_SECONDS})
      )::int as overdue,
      max(extract(epoch from (clock_timestamp() - run_at))) filter (
        where locked_by is null and attempts < max_attempts
          and run_at < clock_timestamp() - make_interval(secs => ${OVERDUE_AFTER_SECONDS})
      )::float8 as oldest,
      count(*) filter (where attempts >= max_attempts)::int as failed,
      count(*) filter (where locked_by is not null)::int as locked
    from graphile_worker._private_jobs
  `.execute(db);
  const row = jobs.rows[0] ?? { overdue: 0, oldest: null, failed: 0, locked: 0 };
  return {
    pools: pools.rows.map((pool) => ({
      poolId: pool.pool_id,
      host: pool.host,
      startedAt: pool.started_at,
      lastSeenAt: pool.last_seen_at,
      releasedAt: pool.released_at,
      secondsSilent: Math.max(0, Math.round(pool.silent)),
    })),
    overdueJobs: row.overdue,
    oldestOverdueSeconds: row.oldest === null ? null : Math.round(row.oldest),
    failedJobs: row.failed,
    lockedJobs: row.locked,
  };
}

/** When the first setup transition was audited (the bootstrap token's first use), or null. */
export async function readSetupStartedAt(store: Store): Promise<Date | null> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('audit_events')
    .select('at')
    .where('action', '=', 'setup.state_changed')
    .orderBy('at', 'asc')
    .limit(1)
    .executeTakeFirst();
  return row?.at ?? null;
}
