// The Check Run and the progress comment of a review (review-progress-and-completion §1, §3, §5;
// WP 1-27). One Check Run for each (session, head SHA), named `Jury Forge`: a trigger updates the
// existing one, never makes a second. What it says at each phase is `checkRunView` (`domain`); this
// keeps it true on the host and says nothing twice.
//
// Retry safety, in the order it matters:
// - the row is claimed before the check is created, so two workers do not both create one;
// - a worker that died after creating but before recording asks the host for its own check by our
//   `external_id` before creating another;
// - saying the same thing again is skipped (the row keeps a hash of what the check last said).
//
// The progress comment is found only among comments the App wrote, by a hidden marker, and is edited,
// never re-posted. The details link is built from the stored origin, never from a request's `Host`.

import { createHash } from 'node:crypto';
import { type ForgeAdapter, ForgeError, type ForgeRepo } from '@jury-forge/contracts';
import {
  CHECK_NAME,
  type CheckPhase,
  canonicalJson,
  checkRunView,
  progressComment,
  progressMarker,
} from '@jury-forge/domain';
import {
  claimCheckRun,
  readCheckRun,
  readOriginSetting,
  recordCheckRunId,
  recordCheckView,
  recordProgressComment,
  type Store,
} from '@jury-forge/store';

export interface ReportContext {
  orgId: string;
  sessionId: string;
  generation: number;
  repo: ForgeRepo;
  prNumber: number;
  headSha: string;
  /** How the review was asked for: the label and the UI picker get a progress comment, the Check Run action does not. */
  trigger: 'label' | 'check_run' | 'ui' | 'policy';
  /** True when the head is in another repository; null when unknown (treated as a fork). */
  fromFork: boolean | null;
}

export interface ReporterDeps {
  store: Store;
  /** The paced adapter: every write takes a slot from the installation's gate. */
  forge: ForgeAdapter;
  /** The App's bot login (`<slug>[bot]`): the only author whose progress comment is ours. */
  botLogin: string;
  /** Post the progress comment on a fork's pull request (default true). */
  commentOnForks?: boolean;
  now?: () => Date;
}

export interface CheckRunReporter {
  report(context: ReportContext, phase: CheckPhase): Promise<void>;
}

/** Phases at which the progress comment may be created, for the triggers that get one. */
const CREATE_PHASES = new Set<CheckPhase['phase']>(['queued', 'started', 'routed']);

export function createCheckRunReporter(deps: ReporterDeps): CheckRunReporter {
  return {
    async report(ctx, phase) {
      const origin = (await readOriginSetting(deps.store))?.url ?? null;
      const sessionUrl =
        origin === null ? null : `${origin.replace(/\/$/, '')}/sessions/${ctx.sessionId}`;
      await updateCheck(deps, ctx, phase, sessionUrl);
      await updateComment(deps, ctx, phase, sessionUrl);
    },
  };
}

async function updateCheck(
  deps: ReporterDeps,
  ctx: ReportContext,
  phase: CheckPhase,
  sessionUrl: string | null,
): Promise<void> {
  const view = checkRunView(phase);
  const hash = createHash('sha256').update(canonicalJson({ view, sessionUrl })).digest('hex');
  const externalId = `${ctx.sessionId}:${ctx.headSha}`;
  const fields = {
    status: view.status,
    ...(view.conclusion === undefined ? {} : { conclusion: view.conclusion }),
    title: view.title,
    summary: view.summary,
    actions: view.actions,
    ...(sessionUrl === null ? {} : { detailsUrl: sessionUrl }),
  };

  const claim = await claimCheckRun(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha);
  if (claim.kind === 'busy') {
    // Another worker is creating this check this moment: try again shortly, do not make a second.
    throw new ForgeError('conflict', 'The Check Run is being created by another worker.');
  }
  if (claim.kind === 'have') {
    if (claim.row.lastViewHash === hash) return;
    await deps.forge.updateCheckRun(ctx.repo, claim.row.externalCheckRunId, fields);
    await recordCheckView(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha, phase.phase, hash);
    return;
  }
  // This worker creates it, unless a worker that died already did.
  const found = await deps.forge.findCheckRunByExternalId(
    ctx.repo,
    ctx.headSha,
    CHECK_NAME,
    externalId,
  );
  let id: number;
  if (found === null) {
    id = (
      await deps.forge.createCheckRun(ctx.repo, {
        name: CHECK_NAME,
        headSha: ctx.headSha,
        externalId,
        ...fields,
      })
    ).id;
  } else {
    id = found.id;
    await deps.forge.updateCheckRun(ctx.repo, id, fields);
  }
  await recordCheckRunId(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha, id);
  await recordCheckView(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha, phase.phase, hash);
}

async function updateComment(
  deps: ReporterDeps,
  ctx: ReportContext,
  phase: CheckPhase,
  sessionUrl: string | null,
): Promise<void> {
  const body = progressComment(
    ctx.sessionId,
    ctx.generation,
    phase,
    { session: sessionUrl },
    `${(deps.now?.() ?? new Date()).toISOString().slice(11, 16)} UTC`,
  );
  if (body === null) return;
  const explicit = ctx.trigger === 'label' || ctx.trigger === 'ui';
  const forkBlocked = ctx.fromFork !== false && deps.commentOnForks === false;
  const mayCreate =
    !forkBlocked && ((CREATE_PHASES.has(phase.phase) && explicit) || phase.phase === 'fallback');

  const ref = { repo: ctx.repo, number: ctx.prNumber };
  const row = await readCheckRun(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha);
  let commentId = row?.progressCommentId ?? null;
  if (commentId === null) {
    const marker = progressMarker(ctx.sessionId, ctx.generation);
    // Only a comment the App wrote counts: anyone else's copy of the marker is ignored.
    const found = await deps.forge.findIssueCommentByMarker(ref, marker, deps.botLogin);
    commentId = found?.id ?? null;
  }
  if (commentId !== null) {
    await deps.forge.updateIssueComment(ctx.repo, commentId, body);
  } else if (mayCreate) {
    commentId = (await deps.forge.createIssueComment(ref, body)).id;
  } else {
    return;
  }
  await recordProgressComment(deps.store, ctx.orgId, ctx.sessionId, ctx.headSha, commentId);
}
