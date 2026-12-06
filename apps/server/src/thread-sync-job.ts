// Thread sync on the server (WP 1-37): read a pull request's review threads from the host and bring each of our
// findings into line with whether a person resolved its thread. It runs at the start of each turn and on a cron,
// so a native "Resolve conversation" reaches the finding without a webhook for it. Read-only on the host.
//
// A thread names a finding only through the hidden marker on its **first** comment, and only when the App wrote
// that comment: a marker in a stranger's thread or in someone's quote is not trusted.

import type { ForgeAdapter } from '@jury-forge/contracts';
import { parseFindingMarker } from '@jury-forge/domain';
import {
  listSessionsToSync,
  readGithubApp,
  readReportTarget,
  type Store,
  type SyncResult,
  syncFindingThreads,
  type ThreadState,
} from '@jury-forge/store';

export const THREAD_SYNC_TASK = 'cron:thread-sync';
export const THREAD_SYNC_CRON = '*/10 * * * *';
/** A tick walks at most this many sessions, so one instance cannot spend GitHub's hourly limit on it. */
export const MAX_SESSIONS_PER_SYNC = 50;

export interface ThreadSyncDeps {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** The App's bot login (`<slug>[bot]`), or null before the App exists: then nothing is trusted, so nothing syncs. */
  botLogin: () => Promise<string | null>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** The stored App's bot login, `<slug>[bot]`, or null before the App exists. */
export async function botLoginOf(store: Store): Promise<string | null> {
  const app = await readGithubApp(store);
  return app === null ? null : `${app.slug}[bot]`;
}

const EMPTY: SyncResult = { resolved: 0, reopened: 0, unchanged: 0, unknown: 0 };

export async function syncSessionThreads(
  deps: ThreadSyncDeps,
  orgId: string,
  sessionId: string,
  forgeOverride?: ForgeAdapter,
): Promise<SyncResult> {
  const login = (await deps.botLogin())?.toLowerCase() ?? null;
  const forge = forgeOverride ?? (await deps.forgeFor(orgId));
  const target = await readReportTarget(deps.store, orgId, sessionId);
  if (login === null || forge === null || target === null) return EMPTY;
  const [owner = '', name = ''] = target.fullName.split('/');
  const threads = await forge.listReviewThreads({
    repo: { installationId: target.installationExternalId, owner, name },
    number: target.prNumber,
  });
  const states: ThreadState[] = [];
  for (const thread of threads) {
    const first = thread.comments[0];
    if (first === undefined || first.author.login.toLowerCase() !== login) continue;
    const fingerprint = parseFindingMarker(first.body);
    if (fingerprint === null) continue;
    states.push({ fingerprint, isResolved: thread.isResolved, threadExternalId: thread.id });
  }
  return syncFindingThreads(deps.store, orgId, sessionId, states);
}

/** The cron: every session that holds a finding sync can still change. One session failing does not stop the rest. */
export async function syncAllSessions(
  deps: ThreadSyncDeps,
  orgId: string,
): Promise<{ sessions: number; resolved: number; reopened: number; failed: number }> {
  const out = { sessions: 0, resolved: 0, reopened: 0, failed: 0 };
  for (const sessionId of await listSessionsToSync(deps.store, orgId, MAX_SESSIONS_PER_SYNC)) {
    out.sessions += 1;
    try {
      const result = await syncSessionThreads(deps, orgId, sessionId);
      out.resolved += result.resolved;
      out.reopened += result.reopened;
    } catch {
      out.failed += 1;
      deps.log?.(
        'warn',
        `thread sync: session ${sessionId} could not be read; the next tick tries again.`,
      );
    }
  }
  return out;
}
