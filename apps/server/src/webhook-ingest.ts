// Webhook ingest (technical-approach §3.3; security.md T-08; WP 1-23). Two halves:
//
// - The request path (`WebhookIngest.accept`) runs after the signature has verified, and does no work
//   beyond what must be durable before GitHub is told 202: a size check, the replay window, then one
//   transaction that inserts the delivery (unique id: a repeat is a no-op), keeps the raw payload as an
//   artefact, and enqueues the `webhook.ingest` job. It never calls GitHub, never reads a repository, and
//   never starts a model call.
// - The job (`ingestJobHandler`, in the `worker`) maps the event to an intent (`domain` `intentOf`),
//   keeps installations and repositories current, hands the intent to the next stage, and finishes the
//   delivery. Sessions and turns arrive with the safety core and the first review (WP 1-26, 1-31):
//   until then the hook has no listener and a delivery ends `processed` with its intent recorded.

import type { JobContext, JobHandler, JobQueue, TenantJobPayload } from '@jury-forge/contracts';
import { eventTime, intentLabel, intentOf, isStale, type WebhookIntent } from '@jury-forge/domain';
import {
  ARTEFACT_MAX_BYTES,
  acceptDelivery,
  type ClaimedDelivery,
  claimDelivery,
  finishDelivery,
  type Store,
  setInstallationStatus,
  upsertRepositories,
} from '@jury-forge/store';
import { SetupProblem } from './setup-service.ts';

export const INGEST_TASK = 'webhook.ingest';
/** A job that keeps failing is tried this many times, then the delivery is marked failed. */
export const INGEST_MAX_ATTEMPTS = 5;

export interface IngestJobPayload extends TenantJobPayload {
  delivery_id: string;
}

export interface WebhookMeta {
  deliveryId: string;
  event: string;
}

export interface WebhookIngestOptions {
  store: Store;
  queue: Pick<JobQueue<Store>, 'enqueueTx'>;
  now?: () => number;
}

export type AcceptOutcome = { duplicate: boolean; ignored: string | null };

export class WebhookIngest {
  readonly #o: WebhookIngestOptions;
  readonly #now: () => number;

  constructor(options: WebhookIngestOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  async accept(
    raw: Buffer,
    meta: WebhookMeta,
    context: { ip?: string | null; requestId?: string | null },
  ): Promise<AcceptOutcome> {
    const base = { deliveryId: meta.deliveryId, event: meta.event, ...context };
    // A payload that cannot be kept as an artefact is not one this product acts on (a push with a huge
    // commit list): record that it came, and move on.
    if (raw.byteLength > ARTEFACT_MAX_BYTES) {
      const result = await acceptDelivery(this.#o.store, {
        ...base,
        action: null,
        installationExternalId: null,
        payload: null,
        ignore: 'ignored:payload_too_large',
      });
      return {
        duplicate: result.duplicate,
        ignored: result.duplicate ? null : 'payload_too_large',
      };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new SetupProblem(400, 'invalid_request', 'The delivery body is not JSON.');
    }
    const record =
      typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    const action = typeof record['action'] === 'string' ? record['action'] : null;
    const installation = (record['installation'] as { id?: unknown } | undefined)?.id;
    const installationExternalId =
      typeof installation === 'number' && Number.isSafeInteger(installation) ? installation : null;

    const stale = isStale(eventTime(meta.event, payload), new Date(this.#now()));
    const result = await acceptDelivery(this.#o.store, {
      ...base,
      action,
      installationExternalId,
      payload: stale ? null : raw,
      ...(stale ? { ignore: 'ignored:stale' } : {}),
      enqueue: async (tx, row) => {
        await this.#o.queue.enqueueTx(tx, {
          task: INGEST_TASK,
          payload: { org_id: row.orgId, delivery_id: row.id },
          maxAttempts: INGEST_MAX_ATTEMPTS,
        });
      },
    });
    return {
      duplicate: result.duplicate,
      ignored: result.duplicate || !result.ignored ? null : 'stale',
    };
  }
}

export interface IngestJobDeps {
  store: Store;
  /** The next stage: called with each intent that is not ignored. WP 1-26 and 1-31 plug in here. */
  onIntent?: (intent: WebhookIntent, delivery: ClaimedDelivery) => Promise<void>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function ingestJobHandler(deps: IngestJobDeps): JobHandler<IngestJobPayload> {
  return async (payload, context) => {
    await runIngestJob(deps, payload.delivery_id, context);
  };
}

export async function runIngestJob(
  deps: IngestJobDeps,
  deliveryId: string,
  context: Pick<JobContext, 'attempt'>,
): Promise<void> {
  const { store } = deps;
  const delivery = await claimDelivery(store, deliveryId);
  // Finished already (the job ran twice), or the row is gone: nothing to do.
  if (delivery === null) return;
  try {
    let parsed: unknown;
    try {
      parsed = delivery.payload === null ? null : JSON.parse(delivery.payload.toString('utf8'));
    } catch {
      parsed = null;
    }
    const intent =
      parsed === null
        ? ({ kind: 'ignored', reason: 'unreadable' } as const)
        : intentOf(delivery.event, parsed);
    await keepStateCurrent(store, intent);
    if (intent.kind !== 'ignored') await deps.onIntent?.(intent, delivery);
    await finishDelivery(store, {
      id: delivery.id,
      status: intent.kind === 'ignored' ? 'ignored' : 'processed',
      intent: intentLabel(intent),
    });
  } catch (error) {
    if (context.attempt >= INGEST_MAX_ATTEMPTS) {
      await finishDelivery(store, { id: delivery.id, status: 'failed', intent: 'failed' }).catch(
        () => false,
      );
      deps.log?.(
        'error',
        `webhook delivery ${delivery.deliveryId} failed after ${context.attempt} attempts`,
      );
    }
    throw error;
  }
}

/** Installations and repositories follow what GitHub says; nothing else is written here. */
async function keepStateCurrent(store: Store, intent: WebhookIntent): Promise<void> {
  switch (intent.kind) {
    case 'installation_changed':
      if (intent.action === 'deleted')
        await setInstallationStatus(store, {
          externalId: intent.installationId,
          status: 'removed',
        });
      else if (intent.action === 'suspend')
        await setInstallationStatus(store, {
          externalId: intent.installationId,
          status: 'suspended',
        });
      else if (intent.action === 'unsuspend')
        await setInstallationStatus(store, { externalId: intent.installationId, status: 'active' });
      return;
    case 'repositories_changed':
      await upsertRepositories(store, {
        installationExternalId: intent.installationId,
        repositories: intent.added,
      });
      return;
    case 'review_requested':
    case 'pr_opened':
    case 'pr_pushed':
    case 'pr_closed':
    case 'reply':
      await upsertRepositories(store, {
        installationExternalId: intent.installationId,
        repositories: [intent.repo],
      });
      return;
    default:
      return;
  }
}
