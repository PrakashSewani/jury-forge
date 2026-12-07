// An admitted review request becomes a session and, when a reviewer can run, a turn (WP 1-26a;
// agentic-review-sessions §3 and §6; review-progress-and-completion §1 and §5). The safety core has
// already said the sender may ask (WP 1-26). Here the router says who runs, and the answer is recorded
// either way:
//
// - a reviewer can run: the session gets a queued turn whose `config_snapshot.route` lists, for every
//   binding, whether it runs and why not when it does not (the session's timeline reads it);
// - none can: the session is marked `needs_human_reason` with the fallback and **no turn is created**.
//   The Check Run's `action_required` and the fallback comment are the next work package (WP 1-27); the
//   point here is that a pull request is never given a clean review by nothing.
//
// The turn is not enqueued here: its job starts with the Check Run (WP 1-27).

import {
  type Fallback,
  type RouteEntry,
  routeReviewers,
  type WebhookIntent,
} from '@jury-forge/domain';
import {
  appendAudit,
  type CurrentVersions,
  lockAndReadTurnByDelivery,
  readRouteCandidates,
  readTurnByDelivery,
  type Store,
} from '@jury-forge/store';
import { CURRENT_PROBE_VERSIONS } from './probe-job.ts';
import type { Admitted } from './trigger-gate.ts';

export interface AdmitDeps {
  store: Store;
  /**
   * Puts the turn's job on the queue in the transaction that creates the turn, so a routed turn never exists
   * without its job (an outbox).
   */
  enqueue?: (
    tx: Store,
    turn: { orgId: string; turnId: string; sessionId: string },
  ) => Promise<void>;
  current?: CurrentVersions;
  now?: () => Date;
}

/** Where the review is, for whatever reports on it (the Check Run, the progress comment). */
export interface AdmitPlace {
  sessionId: string;
  generation: number;
  installationId: string;
  repositoryId: string;
}

export type AdmitResult =
  | ({ outcome: 'turn'; turnId: string; entries: RouteEntry[] } & AdmitPlace)
  | ({ outcome: 'fallback'; fallback: Fallback; entries: RouteEntry[] } & AdmitPlace)
  /** The installation or repository is not known (yet): nothing was recorded. */
  | { outcome: 'unknown_repository' };

type ReviewIntent = Extract<WebhookIntent, { kind: 'review_requested' }>;

/** The `needs_human_reason` the session shows for each fallback. */
export const FALLBACK_REASON: Record<Fallback, string> = {
  no_bindings: 'no_reviewer_bound',
  required_unavailable: 'required_reviewer_unavailable',
  none_runnable: 'no_reviewer_can_run',
};

export async function admitReview(
  deps: AdmitDeps,
  orgId: string,
  admitted: Pick<Admitted, 'untrusted'> & {
    intent: ReviewIntent;
    /** The webhook delivery: a retried job finds the turn it already made instead of making another. */
    deliveryId?: string;
    /**
     * `try` is the owner's dry run (WP 1-43): the same routing and the same pipeline up to the publish step, and nothing
     * about the pull request's session changes (no fallback note, no head recorded) and nothing is ever posted.
     */
    purpose?: 'review' | 'try';
  },
): Promise<AdmitResult> {
  const { intent } = admitted;
  const scope = deps.store.forOrg(orgId);
  const installation = await scope
    .selectFrom('installations')
    .select('id')
    .where('external_id', '=', String(intent.installationId))
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (installation === undefined) return { outcome: 'unknown_repository' };
  const repository = await scope
    .selectFrom('repositories')
    .select('id')
    .where('installation_id', '=', installation.id)
    .where('external_id', '=', String(intent.repo.externalId))
    .executeTakeFirst();
  if (repository === undefined) return { outcome: 'unknown_repository' };

  const session = await sessionFor(
    deps.store,
    orgId,
    installation.id,
    repository.id,
    intent.prNumber,
  );
  const candidates = await readRouteCandidates(deps.store, orgId, {
    installationId: installation.id,
    repositoryId: repository.id,
    sessionId: session.id,
    requesterLogin: intent.sender.login,
    current: deps.current ?? CURRENT_PROBE_VERSIONS,
    ...(deps.now === undefined ? {} : { now: deps.now() }),
  });
  const route = routeReviewers(candidates);
  const place: AdmitPlace = {
    sessionId: session.id,
    generation: session.generation,
    installationId: installation.id,
    repositoryId: repository.id,
  };

  if (admitted.deliveryId !== undefined) {
    const prior = await readTurnByDelivery(deps.store, orgId, session.id, admitted.deliveryId);
    if (prior !== undefined) {
      const entries = ((prior.config_snapshot as { route?: RouteEntry[] } | null)?.route ??
        []) as RouteEntry[];
      return { outcome: 'turn', turnId: prior.id, entries, ...place };
    }
  }

  return deps.store.transaction(async (tx) => {
    const txScope = tx.forOrg(orgId);
    // Two admissions of one delivery at the same moment wait for each other here; the second finds the first's turn.
    if (admitted.deliveryId !== undefined) {
      const prior = await lockAndReadTurnByDelivery(tx, orgId, session.id, admitted.deliveryId);
      if (prior !== undefined) {
        const entries = ((prior.config_snapshot as { route?: RouteEntry[] } | null)?.route ??
          []) as RouteEntry[];
        return { outcome: 'turn', turnId: prior.id, entries, ...place } as const;
      }
    }
    const dryRun = admitted.purpose === 'try';
    if (route.outcome === 'fallback') {
      if (dryRun)
        return { outcome: 'fallback', fallback: route.fallback, entries: route.entries, ...place };
      await txScope
        .update('pr_sessions', { needs_human_reason: FALLBACK_REASON[route.fallback] })
        .where('id', '=', session.id)
        .execute();
      await appendAudit(txScope, {
        actorType: 'system',
        action: 'router.fallback',
        targetType: 'pr_session',
        targetId: session.id,
        after: {
          fallback: route.fallback,
          entries: json(route.entries),
          requested_by: intent.sender.login,
        },
      });
      return { outcome: 'fallback', fallback: route.fallback, entries: route.entries, ...place };
    }
    if (!dryRun) {
      await txScope
        .update('pr_sessions', { needs_human_reason: null })
        .where('id', '=', session.id)
        .execute();
    }
    // The session remembers the head its generation is for, once: a later push that names it is a redelivery.
    if (intent.headSha !== null && !dryRun) {
      await txScope
        .update('pr_sessions', { head_sha: intent.headSha })
        .where('id', '=', session.id)
        .where('head_sha', 'is', null)
        .execute();
    }
    const turn = await txScope
      .insertInto('session_turns', {
        session_id: session.id,
        generation: session.generation,
        trigger: dryRun ? 'ui' : intent.via === 'label' ? 'label' : 'check_run',
        intent: dryRun ? 'try' : 'review',
        actor_login: intent.sender.login,
        config_snapshot: JSON.stringify({
          delivery_id: admitted.deliveryId ?? null,
          head_sha: intent.headSha,
          untrusted: admitted.untrusted,
          reviewers: route.entries
            .filter((e) => e.decision === 'run')
            .map((e) => ({
              reviewer_id: e.reviewerId,
              version_id: e.versionId,
              slug: e.slug,
            })),
          route: route.entries,
        }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await appendAudit(txScope, {
      actorType: 'system',
      action: 'router.routed',
      targetType: 'session_turn',
      targetId: turn.id,
      turnId: turn.id,
      after: { entries: json(route.entries), requested_by: intent.sender.login },
    });
    await deps.enqueue?.(tx, { orgId, turnId: turn.id, sessionId: session.id });
    return { outcome: 'turn', turnId: turn.id, entries: route.entries, ...place };
  });
}

/** Route entries as plain JSON objects (an interface has no index signature, a copy does). */
const json = (entries: readonly RouteEntry[]) => entries.map((e) => ({ ...e }));

/** The pull request's session: one for each (installation, repository, pull request). */
async function sessionFor(
  store: Store,
  orgId: string,
  installationId: string,
  repositoryId: string,
  prNumber: number,
): Promise<{ id: string; generation: number }> {
  const scope = store.forOrg(orgId);
  const find = () =>
    scope
      .selectFrom('pr_sessions')
      .select(['id', 'generation'])
      .where('installation_id', '=', installationId)
      .where('repository_id', '=', repositoryId)
      .where('pr_number', '=', prNumber)
      .executeTakeFirst();
  const existing = await find();
  if (existing !== undefined) return existing;
  try {
    return await scope
      .insertInto('pr_sessions', {
        installation_id: installationId,
        repository_id: repositoryId,
        pr_number: prNumber,
      })
      .returning(['id', 'generation'])
      .executeTakeFirstOrThrow();
  } catch (error) {
    // Two requests for the same pull request at once: the unique key makes the second find the first.
    const raced = await find();
    if (raced !== undefined) return raced;
    throw error;
  }
}
