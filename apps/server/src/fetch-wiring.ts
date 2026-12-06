// The server's side of the `fetch` step (WP 1-29): where a turn's diff is kept, and where a turn's pull
// request is. The step itself is in `pipeline`, which depends on neither the store nor the host.

import type { DiffSink } from '@jury-forge/contracts';
import type { FetchTarget } from '@jury-forge/pipeline';
import { ARTEFACT_MAX_BYTES, putArtefact, readReportTarget, type Store } from '@jury-forge/store';

/** Artefacts are kept thirty days (security.md "Data at rest"); the retention cron deletes them after. */
export const DIFF_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A turn's diff as an expiring artefact. It is stored as the host sent it: the redaction that keeps a
 * secret in a diff out of a provider's request runs where the prompt is built, and the diff is code the
 * operator's own instance already holds.
 */
export function diffSinkFor(store: Store, now: () => Date = () => new Date()): DiffSink {
  return {
    maxBytes: ARTEFACT_MAX_BYTES,
    async put(orgId, diff) {
      const stored = await putArtefact(store.forOrg(orgId), {
        kind: 'diff',
        bytes: diff,
        redacted: false,
        expiresAt: new Date(now().getTime() + DIFF_RETENTION_MS),
      });
      return { id: stored.id, size: stored.size, sha256: stored.sha256 };
    },
  };
}

/** The pull request a turn is for, from its session. */
export function targetLoaderFor(
  store: Store,
): (turn: { orgId: string; sessionId: string }) => Promise<FetchTarget | null> {
  return async (turn) => {
    const target = await readReportTarget(store, turn.orgId, turn.sessionId);
    if (target === null) return null;
    const [owner = '', name = ''] = target.fullName.split('/');
    return {
      repo: { installationId: target.installationExternalId, owner, name },
      prNumber: target.prNumber,
    };
  };
}
