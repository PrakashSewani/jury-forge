// The server's side of the `fetch` step (WP 1-29): where a turn's diff is kept, and where a turn's pull
// request is. The step itself is in `pipeline`, which depends on neither the store nor the host.

import type { DiffStore, PublishRecorder } from '@jury-forge/contracts';
import { inputTokenCap } from '@jury-forge/domain';
import type {
  FetchTarget,
  GroundStepDeps,
  PlanBudget,
  PromptReviewer,
  PublishTarget,
} from '@jury-forge/pipeline';
import {
  ARTEFACT_MAX_BYTES,
  artefactRetentionMs,
  getArtefact,
  putArtefact,
  readReportTarget,
  recordPublishedReview,
  type Store,
  suppressedFingerprints,
} from '@jury-forge/store';

/**
 * A turn's diff as an expiring artefact. It is stored as the host sent it: the redaction that keeps a
 * secret in a diff out of a provider's request runs where the prompt is built, and the diff is code the
 * operator's own instance already holds.
 */
export function diffStoreFor(store: Store, now: () => Date = () => new Date()): DiffStore {
  return {
    maxBytes: ARTEFACT_MAX_BYTES,
    async get(orgId, id) {
      const stored = await getArtefact(store.forOrg(orgId), id);
      return stored === null || stored === undefined || stored.kind !== 'diff'
        ? null
        : stored.bytes;
    },
    async put(orgId, diff) {
      const stored = await putArtefact(store.forOrg(orgId), {
        kind: 'diff',
        bytes: diff,
        redacted: false,
        // Kept for the owner's retention setting (30 days unless changed; security.md "Data at rest"); the cron deletes after.
        expiresAt: new Date(now().getTime() + (await artefactRetentionMs(store, orgId))),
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

/**
 * The plan step's budget for a turn: the smallest input cap among the reviewers the router chose for it
 * (Q-031: the smaller of 70 % of the model's context window and 100,000 tokens, 32,000 when the window is
 * unknown), and the repository's language. Null when the turn named no reviewer or none has a model.
 */
export function budgetLoaderFor(
  store: Store,
): (turn: { orgId: string; turnId: string; sessionId: string }) => Promise<PlanBudget | null> {
  return async (turn) => {
    const scope = store.forOrg(turn.orgId);
    const row = await scope
      .selectFrom('session_turns')
      .select('config_snapshot')
      .where('id', '=', turn.turnId)
      .executeTakeFirst();
    const reviewers =
      (row?.config_snapshot as { reviewers?: { version_id: string | null }[] } | null)?.reviewers ??
      [];
    let cap: number | null = null;
    for (const reviewer of reviewers) {
      if (reviewer.version_id === null) continue;
      const model = await scope
        .selectFrom('reviewer_versions')
        .innerJoin('provider_models', (join) =>
          join
            .onRef('provider_models.id', '=', 'reviewer_versions.provider_model_id')
            .onRef('provider_models.org_id', '=', 'reviewer_versions.org_id'),
        )
        .select('provider_models.context_window as window')
        .where('reviewer_versions.id', '=', reviewer.version_id)
        .executeTakeFirst();
      if (model === undefined) continue;
      const reviewerCap = inputTokenCap(model.window);
      cap = cap === null ? reviewerCap : Math.min(cap, reviewerCap);
    }
    if (cap === null) return null;
    const language = await scope
      .selectFrom('session_turns')
      .innerJoin('pr_sessions', (join) =>
        join
          .onRef('pr_sessions.id', '=', 'session_turns.session_id')
          .onRef('pr_sessions.org_id', '=', 'session_turns.org_id'),
      )
      .innerJoin('repositories', (join) =>
        join
          .onRef('repositories.id', '=', 'pr_sessions.repository_id')
          .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
      )
      .select('repositories.language as language')
      .where('session_turns.id', '=', turn.turnId)
      .executeTakeFirst();
    return { inputCapTokens: cap, repoLanguage: language?.language ?? null };
  };
}

/**
 * The reviewer a turn runs, for the prompt: its role, its version, the operator's notes on that version, and
 * its model's input cap. Only the first routed reviewer in the MVP (one built-in reviewer); null when the
 * turn routed none.
 */
export function reviewerLoaderFor(
  store: Store,
): (turn: { orgId: string; turnId: string; sessionId: string }) => Promise<PromptReviewer | null> {
  const budget = budgetLoaderFor(store);
  return async (turn) => {
    const scope = store.forOrg(turn.orgId);
    const row = await scope
      .selectFrom('session_turns')
      .select('config_snapshot')
      .where('id', '=', turn.turnId)
      .executeTakeFirst();
    const first = (
      row?.config_snapshot as {
        reviewers?: { reviewer_id: string; version_id: string | null; slug: string }[];
      } | null
    )?.reviewers?.[0];
    if (first === undefined || first.version_id === null) return null;
    const version = await scope
      .selectFrom('reviewer_versions')
      .innerJoin('reviewers', (join) =>
        join
          .onRef('reviewers.id', '=', 'reviewer_versions.reviewer_id')
          .onRef('reviewers.org_id', '=', 'reviewer_versions.org_id'),
      )
      .select([
        'reviewers.role as role',
        'reviewer_versions.instructions as instructions',
        'reviewer_versions.provider_model_id as provider_model_id',
      ])
      .where('reviewer_versions.id', '=', first.version_id)
      .executeTakeFirst();
    const caps = await budget(turn);
    if (version === undefined || caps === null || version.provider_model_id === null) return null;
    return {
      role: version.role,
      slug: first.slug,
      versionId: first.version_id,
      providerModelId: version.provider_model_id,
      operatorNotes: version.instructions,
      inputCapTokens: caps.inputCapTokens,
    };
  };
}

/** The ground step's scope and suppression lookups, over the store. */
export function groundLookupsFor(store: Store): Pick<GroundStepDeps, 'loadScope' | 'suppressed'> {
  return {
    async loadScope(turn) {
      const row = await store
        .forOrg(turn.orgId)
        .selectFrom('pr_sessions')
        .select('repository_id')
        .where('id', '=', turn.sessionId)
        .executeTakeFirst();
      return row === undefined ? null : { repositoryId: row.repository_id };
    },
    suppressed: (turn, fingerprints) =>
      suppressedFingerprints(store, turn.orgId, turn.sessionId, fingerprints),
  };
}

/** The publish step's recorder, over the store. */
export function publishRecorderFor(store: Store): PublishRecorder {
  return {
    async record(orgId, input) {
      await recordPublishedReview(store, orgId, input);
    },
  };
}

/** The pull request a turn publishes to, and the reviewer's name, for the review's provenance line. */
export function publishTargetLoaderFor(
  store: Store,
  sessionUrl: (sessionId: string) => Promise<string | null>,
): (turn: { orgId: string; turnId: string; sessionId: string }) => Promise<PublishTarget | null> {
  const target = targetLoaderFor(store);
  return async (turn) => {
    const base = await target(turn);
    if (base === null) return null;
    const row = await store
      .forOrg(turn.orgId)
      .selectFrom('session_turns')
      .select('config_snapshot')
      .where('id', '=', turn.turnId)
      .executeTakeFirst();
    const first = (row?.config_snapshot as { reviewers?: { slug: string }[] } | null)
      ?.reviewers?.[0];
    const reviewer =
      first === undefined
        ? null
        : await store
            .forOrg(turn.orgId)
            .selectFrom('reviewers')
            .select('name')
            .where('slug', '=', first.slug)
            .executeTakeFirst();
    return {
      repo: base.repo,
      prNumber: base.prNumber,
      reviewerName: reviewer?.name ?? 'Jury Forge',
      sessionUrl: await sessionUrl(turn.sessionId),
    };
  };
}
