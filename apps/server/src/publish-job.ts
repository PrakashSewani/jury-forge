// The `publish.github` job (ADR-0024 section 7; job-pipeline.md; WP 1-25): every GitHub write of a
// turn runs here, under the installation's queue. The serial key `install:<installation id>:writes`
// makes the jobs of one installation run one at a time across all workers, the installation's gate
// holds them to one mutation a second, and a limit from GitHub puts the job back for the time GitHub
// (or the backoff rule) says instead of sleeping in a worker.
//
// What the job posts is the turn's publish step's business (the pipeline, WP 1-31 on): this module is
// the queue around it. The payload carries ids only; the step reads the current state.

import {
  type ForgeAdapter,
  ForgeError,
  type JobContext,
  type JobHandler,
  type JobQueue,
  type JobSpec,
  type TenantJobPayload,
} from '@jury-forge/contracts';
import { createPacedForge } from '@jury-forge/forge';
import { type Store, writeGateFor } from '@jury-forge/store';

export const PUBLISH_TASK = 'publish.github';
/** The attempts the queue gives a job for an outage; limits do not use them (they re-enqueue). */
export const PUBLISH_MAX_ATTEMPTS = 5;
/** A job held back this many times is a stuck installation: it fails and is audited, not looped. */
export const MAX_PUBLISH_REQUEUES = 20;

export interface PublishJobPayload extends TenantJobPayload {
  /** Our `installations.id`. */
  installation_id: string;
  turn_id: string;
  /** How many times a limit has put this job back. */
  requeues?: number;
}

/** The queue name of an installation's writes. */
export function writeQueueKey(installationId: string): string {
  return `install:${installationId}:writes`;
}

export function publishJobSpec(
  payload: PublishJobPayload,
  runAt?: Date,
): JobSpec<PublishJobPayload> {
  return {
    task: PUBLISH_TASK,
    payload,
    serialKey: writeQueueKey(payload.installation_id),
    maxAttempts: PUBLISH_MAX_ATTEMPTS,
    ...(runAt === undefined ? {} : { runAt }),
  };
}

export interface PublishContext {
  /** Every mutation through it is paced by the installation's gate. */
  forge: ForgeAdapter;
  payload: PublishJobPayload;
  job: JobContext;
}

export interface PublishJobDeps {
  store: Store;
  queue: Pick<JobQueue<Store>, 'enqueue'>;
  /** The unpaced adapter for this org, or null when there is no GitHub App yet. */
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** The turn's publish step (the pipeline provides it). */
  run: (context: PublishContext) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function publishJobHandler(deps: PublishJobDeps): JobHandler<PublishJobPayload> {
  const now = deps.now ?? Date.now;
  return async (payload, job) => {
    const inner = await deps.forgeFor(payload.org_id);
    if (inner === null) {
      // No GitHub App: nothing can be written, and a retry will not change that.
      deps.log?.('error', `publish.github: no GitHub App for org ${payload.org_id}.`);
      throw new ForgeError('unauthorized', 'There is no GitHub App to publish with.');
    }
    const forge = createPacedForge(
      inner,
      writeGateFor(deps.store, payload.org_id, payload.installation_id),
      { signal: job.signal, ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }) },
    );
    try {
      await deps.run({ forge, payload, job });
    } catch (error) {
      if (!(error instanceof ForgeError) || error.code !== 'rate_limited') throw error;
      const requeues = payload.requeues ?? 0;
      if (requeues >= MAX_PUBLISH_REQUEUES) throw error;
      // The gate already holds the installation off; run again when it is free.
      const seconds = Math.max(1, error.retryAfterSeconds ?? 60);
      await deps.queue.enqueue(
        publishJobSpec({ ...payload, requeues: requeues + 1 }, new Date(now() + seconds * 1000)),
      );
      deps.log?.(
        'warn',
        `publish.github: limited; put back for ${seconds} s (requeue ${requeues + 1}).`,
      );
    }
  };
}
