// Retention (security.md "Data at rest"; technical-approach §3.3; WP 1-28a): once a day, delete the
// artefacts whose time has passed (payloads, diffs, and redacted provider exchanges are kept 30 days),
// and let graphile-worker drop the queue rows nothing uses (spike S-A R6). Nothing else is deleted here:
// audit rows are append-only (migration 0006) and leave only with an org purge.

import type { JobHandler } from '@jury-forge/contracts';
import type { GraphileJobQueue, Store } from '@jury-forge/store';

export const RETENTION_TASK = 'cron:retention';
/** 04:07 UTC every day. */
export const RETENTION_CRON = '7 4 * * *';
/** One pass deletes at most this many artefacts, oldest first; a larger backlog takes more passes. */
export const RETENTION_BATCH = 5000;

export interface RetentionDeps {
  store: Store;
  queue: Pick<GraphileJobQueue, 'cleanup'>;
  now?: () => Date;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export async function runRetention(deps: RetentionDeps): Promise<{ artefacts: number }> {
  let artefacts = 0;
  // Up to ten batches a day: a day's expiry is far below that, and a backlog drains over a few days.
  for (let pass = 0; pass < 10; pass += 1) {
    const deleted = await deps.store.deleteExpiredArtefacts({
      limit: RETENTION_BATCH,
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    });
    artefacts += deleted;
    if (deleted < RETENTION_BATCH) break;
  }
  await deps.queue.cleanup();
  deps.log?.('info', `retention: ${artefacts} expired artefact(s) deleted.`);
  return { artefacts };
}

export function retentionHandler(deps: RetentionDeps): JobHandler<unknown> {
  return async () => {
    await runRetention(deps);
  };
}
