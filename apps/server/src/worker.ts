// The `worker` role (deployment.md §3): takes queue jobs and runs cron, with the ADR-0037
// heartbeat. It runs the `provider.probe` and `webhook.ingest` jobs, the reconciler, the stuck-turn
// sweep, the catalogue refresh, and retention (WP 1-28 and 1-28a); the turn steps arrive with M1.5.
// The image runs it as `main.js worker`. On SIGTERM it stops taking jobs and waits for running
// ones, aborting them after graphile-worker's 5 s timeout, so the Compose stop grace period is
// above that (spike S-A R4). A fenced worker exits 1 and the restart policy starts a fresh one.
// It refuses to start when the master key does not open the key probe (WP 1-15a).

import type { ForgeAdapter } from '@jury-forge/contracts';
import type { Egress, EgressRule } from '@jury-forge/gateway';
import { PROMPT_FILES } from '@jury-forge/pipeline';
import {
  createStore,
  GraphileJobQueue,
  instanceOrgId,
  type QueueLogLevel,
  readOriginSetting,
} from '@jury-forge/store';
import type { Logger } from 'pino';
import {
  CATALOG_CRON,
  CATALOG_CRON_TASK,
  catalogCronHandler,
  REFRESH_TASK,
  refreshJobHandler,
} from './catalog-refresh-job.ts';
import { EnvError, loadRoleEnv, type RoleEnv } from './env.ts';
import { createForge } from './forge.ts';
import { createLogger } from './logger.ts';
import { MasterKeyCheckError, verifyMasterKeyAtStart } from './master-key-check.ts';
import { createModelGateway } from './model-gateway.ts';
import { observeReply } from './observe-reply.ts';
import { PROBE_TASK, probeJobHandler } from './probe-job.ts';
import { handlePush } from './push-handling.ts';
import { RECONCILER_CRON, RECONCILER_TASK, reconcileLabels } from './reconciler.ts';
import { handleReply } from './reply-trigger.ts';
import { RETENTION_CRON, RETENTION_TASK, retentionHandler } from './retention.ts';
import { startReview } from './review-start.ts';
import { waitForSignal } from './shutdown.ts';
import { STUCK_SWEEP_CRON, STUCK_SWEEP_TASK, sweepStuckTurns } from './stuck-sweep.ts';
import {
  botLoginOf,
  syncAllSessions,
  THREAD_SYNC_CRON,
  THREAD_SYNC_TASK,
} from './thread-sync-job.ts';
import { triggerListener } from './trigger-gate.ts';
import { TURN_TASK, turnJobHandler, turnJobSpec } from './turn-job.ts';
import { INGEST_TASK, ingestJobHandler } from './webhook-ingest.ts';

export interface RunningWorker {
  poolId: string | null;
  /** Resolves with the pool id when the worker is fenced and has stopped (ADR-0037). */
  fenced: Promise<string>;
  stop: () => Promise<void>;
}

export interface StartWorkerOptions {
  env: RoleEnv;
  logger: Logger;
  /** Defaults to the queue's 30 s (ADR-0037); tests shorten it. */
  heartbeatMs?: number;
  /** Builds the egress for a provider call; defaults to the real module, tests pass a fake network. */
  providerEgress?: (rule: EgressRule) => Egress;
  /** The GitHub adapter for the org; defaults to the instance's, which reaches the real host. Tests pass a fake. */
  forgeFor?: (orgId: string) => Promise<ForgeAdapter | null>;
}

export async function startWorker(options: StartWorkerOptions): Promise<RunningWorker> {
  const { env, logger } = options;
  const store = createStore({ databaseUrl: env.databaseUrl, maxConnections: 5 });
  try {
    await verifyMasterKeyAtStart(store, env.masterKey);
  } catch (error) {
    await store.destroy();
    throw error;
  }
  // The prompt files are read when the pipeline loads; a build that left them out stops here, not at
  // the first review (WP 1-31).
  if (!PROMPT_FILES.has('trust-rules') || !PROMPT_FILES.has('juror-correctness')) {
    await store.destroy();
    throw new Error('The built-in prompt files are missing from this build.');
  }
  let onFenced: (poolId: string) => void = () => {};
  const fenced = new Promise<string>((resolve) => {
    onFenced = resolve;
  });
  const queue = new GraphileJobQueue(store, {
    databaseUrl: env.databaseUrl,
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    onFenced: (poolId) => onFenced(poolId),
    log: (level: QueueLogLevel, message: string) => logger[level](message),
  });
  queue.onJob(
    PROBE_TASK,
    probeJobHandler({
      store,
      masterKey: env.masterKey,
      proxyUrl: process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? null,
      ...(options.providerEgress === undefined ? {} : { egressFor: options.providerEgress }),
      log: (level, message) => logger[level](message),
    }),
  );
  const proxyUrl = process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? null;
  // One adapter for the life of the worker once the App exists: building it opens an egress, and the
  // App's identity does not change. Before the App exists it is null each time and asked again.
  let sharedForge: ForgeAdapter | null = null;
  const forgeFor =
    options.forgeFor ??
    (async () => {
      sharedForge ??= await createForge({ store, masterKey: env.masterKey, proxyUrl });
      return sharedForge;
    });
  const log = (level: 'info' | 'warn' | 'error', message: string) => logger[level](message);
  // WP 1-26: who may start a review. A webhook's intent and a reconciled label go the same way.
  const listener = triggerListener(
    {
      store,
      forgeFor,
      onAdmitted: async (admitted) => {
        const orgId = await instanceOrgId(store);
        const result = await startReview(
          {
            store,
            forgeFor,
            // The turn's job is queued in the transaction that creates the turn.
            enqueue: (tx, turn) =>
              queue
                .enqueueTx(tx, turnJobSpec(turn.orgId, turn.turnId, turn.sessionId))
                .then(() => undefined),
          },
          orgId,
          admitted,
        );
        const what = `${admitted.intent.repo.fullName}#${admitted.intent.prNumber}`;
        if (result.outcome === 'turn')
          logger.info(`Review of ${what} routed: turn ${result.turnId}.`);
        else if (result.outcome === 'fallback')
          logger.warn(`Review of ${what} not started: ${result.fallback}.`);
        else logger.warn(`Review of ${what} not started: the repository is not known yet.`);
      },
      log,
    },
    () => instanceOrgId(store),
  );
  queue.onJob(
    INGEST_TASK,
    ingestJobHandler({
      store,
      // Every comment on a reviewed pull request is kept as context, then the safety core decides what it may start.
      onIntent: async (intent, delivery) => {
        if (intent.kind === 'reply') {
          const orgId = await instanceOrgId(store);
          const observed = await observeReply({ store }, orgId, intent);
          // A person's comment may start a turn that answers it (the safety core and the budgets decide).
          if (observed !== null) {
            const outcome = await handleReply(
              { store, forgeFor, queue, log },
              orgId,
              intent,
              delivery,
              observed,
            );
            if (outcome.action === 'queued')
              logger.info(`A reply was queued: turn ${outcome.turnId}.`);
          }
        }
        // A push moves the session to a new generation; a turn for the old head is stopped (WP 1-39).
        if (intent.kind === 'pr_pushed') {
          await handlePush({ store, forgeFor, log }, await instanceOrgId(store), intent);
        }
        await listener(intent, delivery);
      },
      log,
    }),
  );
  // The review itself: the six steps of a turn (WP 1-34).
  queue.onJob(
    TURN_TASK,
    turnJobHandler({
      store,
      forgeFor,
      gateway: createModelGateway({
        store,
        masterKey: env.masterKey,
        proxyUrl,
        ...(options.providerEgress === undefined ? {} : { egressFor: options.providerEgress }),
      }),
      sessionUrl: async (id) => {
        const origin = (await readOriginSetting(store))?.url ?? null;
        return origin === null ? null : `${origin.replace(/\/$/, '')}/sessions/${id}`;
      },
      log,
    }),
  );

  // Scheduled work (job-pipeline.md): the cron runs here, in every worker, and fires once across them.
  queue.schedule(RECONCILER_TASK, RECONCILER_CRON);
  queue.onJob(RECONCILER_TASK, async () => {
    await reconcileLabels({ store, forgeFor, listener, log }, await instanceOrgId(store));
  });
  queue.schedule(STUCK_SWEEP_TASK, STUCK_SWEEP_CRON);
  queue.onJob(STUCK_SWEEP_TASK, async () => {
    await sweepStuckTurns({ store, forgeFor, log }, await instanceOrgId(store));
  });
  queue.schedule(THREAD_SYNC_TASK, THREAD_SYNC_CRON);
  queue.onJob(THREAD_SYNC_TASK, async () => {
    await syncAllSessions(
      { store, forgeFor, botLogin: () => botLoginOf(store), log },
      await instanceOrgId(store),
    );
  });
  queue.schedule(CATALOG_CRON_TASK, CATALOG_CRON);
  queue.onJob(CATALOG_CRON_TASK, catalogCronHandler({ store, queue }));
  queue.onJob(
    REFRESH_TASK,
    refreshJobHandler({
      store,
      masterKey: env.masterKey,
      proxyUrl,
      ...(options.providerEgress === undefined ? {} : { egressFor: options.providerEgress }),
      log,
    }),
  );
  queue.schedule(RETENTION_TASK, RETENTION_CRON);
  queue.onJob(RETENTION_TASK, retentionHandler({ store, queue, log }));
  const stop = async () => {
    try {
      await queue.stop();
    } finally {
      await store.destroy();
    }
  };
  try {
    await queue.start();
  } catch (error) {
    await stop();
    throw error;
  }
  return { poolId: queue.poolId, fenced, stop };
}

/** `main.js worker`: runs until SIGTERM or SIGINT (exit 0) or until fenced (exit 1). */
export async function runWorker(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  if (argv.length > 0) {
    process.stderr.write('usage: worker\n');
    return 2;
  }
  let roleEnv: RoleEnv;
  try {
    roleEnv = loadRoleEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      process.stderr.write(`worker: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  const logger = createLogger(roleEnv.logLevel, 'worker');
  const { signal, dispose } = waitForSignal();
  let running: RunningWorker;
  try {
    running = await startWorker({ env: roleEnv, logger });
  } catch (error) {
    dispose();
    if (error instanceof MasterKeyCheckError) {
      logger.fatal({ code: error.code }, error.message);
    } else {
      logger.fatal({ err: error }, 'worker failed to start');
    }
    return 1;
  }
  logger.info({ poolId: running.poolId }, 'worker started');
  const outcome = await Promise.race([
    signal.then((name) => ({ kind: 'signal' as const, name })),
    running.fenced.then((poolId) => ({ kind: 'fenced' as const, poolId })),
  ]);
  dispose();
  if (outcome.kind === 'fenced') {
    logger.error({ poolId: outcome.poolId }, 'worker fenced; exiting so a fresh one starts');
    await running.stop();
    return 1;
  }
  logger.info({ signal: outcome.name }, 'worker stopping');
  await running.stop();
  logger.info('worker stopped');
  return 0;
}
