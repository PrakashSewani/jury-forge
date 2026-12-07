// The `turn.run` job (job-pipeline.md "Turn lifecycle"; review-progress-and-completion §1; WP 1-34): runs a
// review turn's six steps (fetch, plan, prompt, juror, ground, publish) under the turn runner, keeps the
// Check Run true as it goes, and finishes it from the outcome. It is the last piece of the first review:
// until it existed a routed turn waited with no job, because a turn with steps missing would have ended as
// a clean review of nothing.
//
// The job is enqueued in the transaction that creates the turn (an outbox), keyed by the session so one
// session's turns run one at a time. A transient failure is retried by the queue; a terminal one finishes the
// turn and the Check Run says why, with the remedy. Reporting is best effort: a Check Run that cannot be
// updated never fails a review, and the stuck-turn sweep (WP 1-28a) completes one that was left running.

import type {
  ForgeAdapter,
  JobHandler,
  JobSpec,
  ModelGateway,
  TenantJobPayload,
} from '@jury-forge/contracts';
import type { CheckPhase } from '@jury-forge/domain';
import { StepFailure } from '@jury-forge/domain';
import { createPacedForge } from '@jury-forge/forge';
import {
  createFetchStep,
  createGroundStep,
  createJurorStep,
  createPlanStep,
  createPromptStep,
  createPublishStep,
  createReplyPublishStep,
  createReplyStep,
  runTurn,
  type TurnStep,
} from '@jury-forge/pipeline';
import { createTurnStore, readReportTarget, type Store, writeGateFor } from '@jury-forge/store';
import type { ReportContext } from './check-run-reporter.ts';
import {
  budgetLoaderFor,
  diffStoreFor,
  groundLookupsFor,
  publishRecorderFor,
  publishTargetLoaderFor,
  reviewerLoaderFor,
  targetLoaderFor,
} from './fetch-wiring.ts';
import { replyContextLoaderFor, replyRecorderFor, replyTargetLoaderFor } from './reply-wiring.ts';
import { reporterFor } from './review-start.ts';
import { botLoginOf, syncSessionThreads } from './thread-sync-job.ts';

export const TURN_TASK = 'turn.run';
/** The queue's attempts for a turn: a transient failure is retried this many times in all. */
export const TURN_MAX_ATTEMPTS = 3;

export interface TurnJobPayload extends TenantJobPayload {
  turn_id: string;
  session_id: string;
}

/** The job for a turn, one at a time for its session. */
export function turnJobSpec(
  orgId: string,
  turnId: string,
  sessionId: string,
): JobSpec<TurnJobPayload> {
  return {
    task: TURN_TASK,
    payload: { org_id: orgId, turn_id: turnId, session_id: sessionId },
    serialKey: `session:${sessionId}`,
    maxAttempts: TURN_MAX_ATTEMPTS,
  };
}

export interface TurnJobDeps {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  gateway: ModelGateway;
  /** The App's bot login; defaults to the stored App's `<slug>[bot]`. */
  botLogin?: () => Promise<string | null>;
  /** The App's slug, for replies; defaults to the stored App's. */
  appSlug?: () => Promise<string | null>;
  /** The instance's origin for the session link; null when it has none. */
  sessionUrl?: (sessionId: string) => Promise<string | null>;
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Tests pass a fixed nonce. */
  nonce?: () => string;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The installation's write interval; tests shorten it (the default is one second). */
  writeIntervalMs?: number;
  /**
   * Fault injection (WP 1-45): called after a step has done its work and before its result is recorded, so a test
   * can lose the worker at the worst moment. Never set in production.
   */
  afterStep?: (step: string, attempt: number) => Promise<void> | void;
}

/** A step that tells the Check Run where the turn is before it does its work. */
function announcing(
  step: TurnStep,
  say: (outputs: ReadonlyMap<string, unknown>) => Promise<void>,
): TurnStep {
  return {
    name: step.name,
    input: (context) => step.input(context),
    async run(input, context) {
      await say(context.outputs);
      return step.run(input, context);
    },
  };
}

export function turnJobHandler(deps: TurnJobDeps): JobHandler<TurnJobPayload> {
  const now = deps.now ?? Date.now;
  return async (payload, job) => {
    const orgId = payload.org_id;
    const turnStore = createTurnStore(deps.store);
    const inner = await deps.forgeFor(orgId);
    const target = await readReportTarget(deps.store, orgId, payload.session_id);
    if (inner === null || target === null) {
      // No App, or the session is gone: nothing can be read or posted.
      await turnStore.finishTurn(
        orgId,
        payload.turn_id,
        'failed',
        inner === null ? 'forge_access' : 'pr_not_found',
      );
      deps.log?.('error', `turn ${payload.turn_id}: no GitHub App or no session.`);
      return;
    }
    const forge = createPacedForge(
      inner,
      writeGateFor(deps.store, orgId, target.installationId, {
        ...(deps.writeIntervalMs === undefined ? {} : { intervalMs: deps.writeIntervalMs }),
      }),
      {
        signal: job.signal,
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      },
    );
    const reporter = await reporterFor(
      {
        store: deps.store,
        forgeFor: async () => inner,
        ...(deps.botLogin === undefined ? {} : { botLogin: deps.botLogin }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
        ...(deps.writeIntervalMs === undefined ? {} : { writeIntervalMs: deps.writeIntervalMs }),
      },
      orgId,
      target.installationId,
      // The unpaced adapter: the reporter paces its own writes through the installation's gate.
      inner,
    );
    const [owner = '', name = ''] = target.fullName.split('/');
    const repo = { installationId: target.installationExternalId, owner, name };
    const turnRow = await deps.store
      .forOrg(orgId)
      .selectFrom('session_turns')
      .select(['trigger', 'intent', 'config_snapshot'])
      .where('id', '=', payload.turn_id)
      .executeTakeFirst();
    const snapshot = (turnRow?.config_snapshot ?? {}) as {
      head_sha?: string | null;
      untrusted?: boolean;
    };

    // A thread a person resolved on the host reaches its finding before this turn reads the session. Best effort:
    // a host that cannot be read must not stop the turn.
    try {
      await syncSessionThreads(
        {
          store: deps.store,
          forgeFor: async () => inner,
          botLogin: deps.botLogin ?? (() => botLoginOf(deps.store)),
        },
        orgId,
        payload.session_id,
        inner,
      );
    } catch {
      deps.log?.('warn', `turn ${payload.turn_id}: thread sync could not read the host.`);
    }

    const started = now();
    /** Tells the Check Run, never failing the review for it. */
    const report = async (phase: CheckPhase, outputs?: ReadonlyMap<string, unknown>) => {
      if (reporter === null) return;
      try {
        const fetched = outputs?.get('fetch') as { pr?: { head_sha?: string } } | undefined;
        const headSha =
          fetched?.pr?.head_sha ??
          snapshot.head_sha ??
          (await inner.getPullRequest({ repo, number: target.prNumber })).headSha;
        const context: ReportContext = {
          orgId,
          sessionId: payload.session_id,
          generation: target.generation,
          repo,
          prNumber: target.prNumber,
          headSha,
          trigger:
            turnRow?.trigger === 'label' ? 'label' : turnRow?.trigger === 'ui' ? 'ui' : 'check_run',
          fromFork: snapshot.untrusted === true ? true : null,
        };
        await reporter.report(context, phase);
      } catch {
        deps.log?.('warn', `turn ${payload.turn_id}: the Check Run could not be updated.`);
      }
    };

    const diffs = diffStoreFor(deps.store);
    const loadReviewer = reviewerLoaderFor(deps.store);
    const steps: TurnStep[] = [
      announcing(createFetchStep({ forge, diffs, loadTarget: targetLoaderFor(deps.store) }), (o) =>
        report({ phase: 'started' }, o),
      ),
      createPlanStep({ diffs, loadBudget: budgetLoaderFor(deps.store) }),
      announcing(
        createPromptStep({
          diffs,
          loadReviewer,
          ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }),
        }),
        async (o) => {
          const plan = o.get('plan') as { coverage?: { reviewable?: number } } | undefined;
          const reviewer = await loadReviewer({
            orgId,
            turnId: payload.turn_id,
            sessionId: payload.session_id,
          });
          await report(
            {
              phase: 'routed',
              reviewers: [reviewer?.slug ?? 'reviewer'],
              files: plan?.coverage?.reviewable ?? null,
            },
            o,
          );
        },
      ),
      announcing(
        createJurorStep({
          diffs,
          loadReviewer,
          gateway: deps.gateway,
          ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }),
        }),
        (o) => report({ phase: 'running', done: 0, total: 1, findings: 0 }, o),
      ),
      createGroundStep({ diffs, ...groundLookupsFor(deps.store) }),
      announcing(
        createPublishStep({
          forge,
          recorder: publishRecorderFor(deps.store),
          loadTarget: publishTargetLoaderFor(
            deps.store,
            async (id) => (await deps.sessionUrl?.(id)) ?? null,
          ),
        }),
        (o) => report({ phase: 'publishing' }, o),
      ),
    ];

    // A step's work is done before its result is recorded: the moment a worker can be lost.
    const faulting = (step: TurnStep): TurnStep =>
      deps.afterStep === undefined
        ? step
        : {
            name: step.name,
            input: (context) => step.input(context),
            async run(input, context) {
              const result = await step.run(input, context);
              await deps.afterStep?.(step.name, context.attempt);
              return result;
            },
          };
    // A reply turn answers a person in a thread: fetch the diff and the rules, answer, post. It leaves the Check Run
    // alone (that belongs to the review) and is finished by the runner like any turn.
    if (turnRow?.intent === 'reply') {
      const replySteps: TurnStep[] = [
        createFetchStep({ forge, diffs, loadTarget: targetLoaderFor(deps.store) }),
        createReplyStep({
          diffs,
          loadContext: replyContextLoaderFor(deps.store, deps.appSlug),
          gateway: deps.gateway,
          ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }),
        }),
        createReplyPublishStep({
          forge,
          recorder: replyRecorderFor(deps.store),
          loadTarget: replyTargetLoaderFor(deps.store, deps.appSlug),
        }),
      ];
      await runTurn({
        store: turnStore,
        orgId,
        turnId: payload.turn_id,
        steps: replySteps.map(faulting),
        attempt: job.attempt,
        maxAttempts: TURN_MAX_ATTEMPTS,
        signal: job.signal,
        now,
      });
      return;
    }
    // A dry run (the owner's "Try on a PR"): the same steps up to the publish step. It posts nothing, records no finding,
    // leaves the Check Run and the session alone, and never closes another turn; its result is read from its own steps.
    if (turnRow?.intent === 'try') {
      const trySteps: TurnStep[] = [
        createFetchStep({ forge, diffs, loadTarget: targetLoaderFor(deps.store) }),
        createPlanStep({ diffs, loadBudget: budgetLoaderFor(deps.store) }),
        createPromptStep({
          diffs,
          loadReviewer,
          ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }),
        }),
        createJurorStep({
          diffs,
          loadReviewer,
          gateway: deps.gateway,
          ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }),
        }),
        createGroundStep({ diffs, ...groundLookupsFor(deps.store) }),
      ];
      await runTurn({
        store: turnStore,
        orgId,
        turnId: payload.turn_id,
        steps: trySteps.map(faulting),
        attempt: job.attempt,
        maxAttempts: TURN_MAX_ATTEMPTS,
        signal: job.signal,
        now,
        closeOlder: false,
      });
      return;
    }
    const failedPhase = (reason: string | null): CheckPhase => ({
      phase: 'failed',
      reason: reason ?? 'unknown',
    });
    try {
      const outcome = await runTurn({
        store: turnStore,
        orgId,
        turnId: payload.turn_id,
        steps: steps.map(faulting),
        attempt: job.attempt,
        maxAttempts: TURN_MAX_ATTEMPTS,
        signal: job.signal,
        now,
      });
      if (outcome.status === 'not_found') return;
      // The turn's own record decides what the Check Run ends as, so a retry after a worker was lost between
      // finishing the turn and telling the Check Run (the runner then answers `already_finished`) still ends it.
      const row = await deps.store
        .forOrg(orgId)
        .selectFrom('session_turns')
        .select(['status', 'stop_reason', 'started_at', 'finished_at'])
        .where('id', '=', payload.turn_id)
        .executeTakeFirst();
      if (row?.status === 'completed') {
        const published = await turnStore.readStep(orgId, payload.turn_id, 'publish');
        const counts = (
          published?.output as
            | { counts?: { findings: number; blocking: number; advisory: number } }
            | undefined
        )?.counts;
        const ran =
          row.started_at !== null && row.finished_at !== null
            ? (row.finished_at as Date).getTime() - (row.started_at as Date).getTime()
            : now() - started;
        await report({
          phase: 'done',
          blocking: counts?.blocking ?? 0,
          advisory: counts?.advisory ?? 0,
          findings: counts?.findings ?? 0,
          seconds: Math.max(0, Math.round(ran / 1000)),
        });
      } else if (row?.status === 'failed' || row?.status === 'budget_stopped') {
        await report(failedPhase(row.stop_reason));
      } else if (row?.status === 'superseded' && row.stop_reason === 'generation_moved') {
        // A push stops the turn and the push handler tells the Check Run, but this job may have announced a later phase
        // after that: its own last word is the cancellation, so the check is never left in progress. (A turn folded into
        // a newer one, `coalesced`, says nothing: the newer turn owns the check.)
        await report({ phase: 'cancelled', by: 'pr_pushed' });
      }
    } catch (error) {
      // A retry is pending, or the attempts are spent: the turn's status says which.
      const turn = await turnStore.loadTurn(orgId, payload.turn_id);
      if (turn?.status === 'failed') {
        await report(failedPhase(error instanceof StepFailure ? error.reason : 'stuck'));
      }
      throw error;
    }
  };
}
