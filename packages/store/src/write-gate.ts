// The durable write gate of one installation (WP 1-25; ADR-0024 section 7): at most one mutation a
// second, and a hold-off after GitHub limits the installation. It is the store's side of the
// `WriteGate` port. The slot is taken in one statement, so two workers never get the same second; the
// database's clock decides, so workers with different clocks agree.

import type { WriteGate } from '@jury-forge/contracts';
import { MIN_WRITE_INTERVAL_MS, writeBackoffSeconds } from '@jury-forge/domain';
import { sql } from 'kysely';
import { executorOf, type Store } from './store.ts';

export class WriteGateError extends Error {
  override name = 'WriteGateError';
}

export interface WriteGateOptions {
  /** Defaults to one second. */
  intervalMs?: number;
}

export function writeGateFor(
  store: Store,
  orgId: string,
  installationId: string,
  options: WriteGateOptions = {},
): WriteGate {
  const intervalMs = options.intervalMs ?? MIN_WRITE_INTERVAL_MS;
  const db = () => executorOf(store);
  return {
    async reserve() {
      // The slot starts at the latest of: the gate's next free time, the end of any hold-off, now.
      const { rows } = await sql<{ wait_ms: number }>`
        insert into installation_write_gates (org_id, installation_id, next_write_at)
        values (${orgId}, ${installationId}, clock_timestamp() + ${intervalMs} * interval '1 millisecond')
        on conflict (installation_id) do update set
          next_write_at = greatest(
            installation_write_gates.next_write_at,
            coalesce(installation_write_gates.blocked_until, '-infinity'::timestamptz),
            clock_timestamp()
          ) + ${intervalMs} * interval '1 millisecond',
          updated_at = clock_timestamp()
        where installation_write_gates.org_id = excluded.org_id
        returning greatest(
          0,
          extract(epoch from (next_write_at - ${intervalMs} * interval '1 millisecond' - clock_timestamp())) * 1000
        )::float8 as wait_ms`.execute(db());
      const row = rows[0];
      if (row === undefined) throw new WriteGateError('The installation is not in this org.');
      return Math.ceil(row.wait_ms);
    },

    async limited(retryAfterSeconds) {
      const run = async (tx: Store) => {
        // The row may not exist yet (a limit on the very first write): create it, then lock it.
        await sql`
          insert into installation_write_gates (org_id, installation_id)
          values (${orgId}, ${installationId})
          on conflict (installation_id) do nothing`.execute(executorOf(tx));
        const { rows } = await sql<{ consecutive_limits: number }>`
          select consecutive_limits from installation_write_gates
          where installation_id = ${installationId} and org_id = ${orgId} for update`.execute(
          executorOf(tx),
        );
        const row = rows[0];
        if (row === undefined) throw new WriteGateError('The installation is not in this org.');
        const seconds = writeBackoffSeconds(retryAfterSeconds, row.consecutive_limits + 1);
        await sql`
          update installation_write_gates set
            consecutive_limits = consecutive_limits + 1,
            blocked_until = greatest(
              coalesce(blocked_until, '-infinity'::timestamptz),
              clock_timestamp() + ${seconds} * interval '1 second'
            ),
            updated_at = clock_timestamp()
          where installation_id = ${installationId}`.execute(executorOf(tx));
        return seconds;
      };
      return db().isTransaction ? run(store) : store.transaction(run);
    },

    async succeeded() {
      await sql`
        update installation_write_gates set consecutive_limits = 0, updated_at = clock_timestamp()
        where installation_id = ${installationId} and org_id = ${orgId} and consecutive_limits > 0`.execute(
        db(),
      );
    },
  };
}

/** A gate row, for tests and `doctor`. */
export async function readWriteGate(
  store: Store,
  installationId: string,
): Promise<{ nextWriteAt: Date; blockedUntil: Date | null; consecutiveLimits: number } | null> {
  const { rows } = await sql<{
    next_write_at: Date;
    blocked_until: Date | null;
    consecutive_limits: number;
  }>`select next_write_at, blocked_until, consecutive_limits from installation_write_gates
     where installation_id = ${installationId}`.execute(executorOf(store));
  const row = rows[0];
  return row === undefined
    ? null
    : {
        nextWriteAt: row.next_write_at,
        blockedUntil: row.blocked_until,
        consecutiveLimits: row.consecutive_limits,
      };
}
