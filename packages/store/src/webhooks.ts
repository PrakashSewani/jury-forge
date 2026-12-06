// Webhook deliveries (technical-approach §3.3 and §5.1; security.md T-08; WP 1-23).
//
// `acceptDelivery` is the whole request path: it inserts the delivery row (unique `delivery_id`, the
// idempotency key), keeps the raw payload as a 30-day artefact, and lets the caller enqueue the
// `webhook.ingest` job, all in one transaction, so a delivery exists only if its job does and a
// repeated delivery is a no-op. Nothing is parsed or decided here. The worker's job claims the row,
// maps the event, keeps installations and repositories current, and finishes the row.

import { putArtefact } from './artefacts.ts';
import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import type { RequestContext } from './setup.ts';
import type { Store } from './store.ts';

/** The raw payload is kept as long as other raw model and webhook traffic (Q-046). */
export const PAYLOAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface AcceptDelivery extends RequestContext {
  deliveryId: string;
  event: string;
  action: string | null;
  /** The sending installation's GitHub id, to link the row when that installation is known. */
  installationExternalId: number | null;
  /** The raw body. Null when it is not kept (an ignored delivery). */
  payload: Buffer | null;
  /** Records the delivery as ignored (with this intent) and starts no job. */
  ignore?: string;
  /** Runs in the same transaction, once the row exists: enqueues the job. */
  enqueue?: (tx: Store, row: { id: string; orgId: string }) => Promise<void>;
  at?: Date;
}

export type AcceptResult = { duplicate: true } | { duplicate: false; id: string; ignored: boolean };

export async function acceptDelivery(store: Store, input: AcceptDelivery): Promise<AcceptResult> {
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const installation =
      input.installationExternalId === null
        ? undefined
        : await scope
            .selectFrom('installations')
            .select('id')
            .where('forge', '=', 'github')
            .where('external_id', '=', String(input.installationExternalId))
            .executeTakeFirst();
    const ignored = input.ignore !== undefined;
    const row = await scope
      .insertInto('webhook_deliveries', {
        delivery_id: input.deliveryId,
        event: input.event,
        action: input.action,
        installation_id: installation?.id ?? null,
        received_at: at,
        status: ignored ? 'ignored' : 'received',
        processed_at: ignored ? at : null,
        intent: input.ignore ?? null,
      })
      .onConflict((conflict) => conflict.column('delivery_id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (row === undefined) return { duplicate: true as const };

    if (input.payload !== null && !ignored) {
      const artefact = await putArtefact(
        scope,
        {
          kind: 'webhook_payload',
          bytes: input.payload,
          redacted: false,
          expiresAt: new Date(at.getTime() + PAYLOAD_RETENTION_MS),
        },
        at,
      );
      await scope
        .update('webhook_deliveries', { payload_artefact_id: artefact.id })
        .where('id', '=', row.id)
        .execute();
    }
    if (!ignored) await input.enqueue?.(tx, { id: row.id, orgId });
    return { duplicate: false as const, id: row.id, ignored };
  });
}

export interface ClaimedDelivery {
  id: string;
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: string | null;
  receivedAt: Date;
  payload: Buffer | null;
}

/** A delivery still waiting for its job, with its payload; null when it is gone or already finished. */
export async function claimDelivery(store: Store, id: string): Promise<ClaimedDelivery | null> {
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const row = await scope
    .selectFrom('webhook_deliveries')
    .select([
      'id',
      'delivery_id',
      'event',
      'action',
      'installation_id',
      'received_at',
      'status',
      'payload_artefact_id',
    ])
    .where('id', '=', id)
    .executeTakeFirst();
  if (row === undefined || row.status !== 'received') return null;
  let payload: Buffer | null = null;
  if (row.payload_artefact_id !== null) {
    const artefact = await scope
      .selectFrom('artefacts')
      .select('bytes')
      .where('id', '=', row.payload_artefact_id)
      .executeTakeFirst();
    payload = artefact?.bytes ?? null;
  }
  return {
    id: row.id,
    deliveryId: row.delivery_id,
    event: row.event,
    action: row.action,
    installationId: row.installation_id,
    receivedAt: row.received_at,
    payload,
  };
}

/** Finishes a delivery once. A delivery already finished is left as it is. Returns whether it moved. */
export async function finishDelivery(
  store: Store,
  input: { id: string; status: 'processed' | 'ignored' | 'failed'; intent: string; at?: Date },
): Promise<boolean> {
  const orgId = await instanceOrgId(store);
  const result = await store
    .forOrg(orgId)
    .update('webhook_deliveries', {
      status: input.status,
      intent: input.intent,
      processed_at: input.at ?? new Date(),
    })
    .where('id', '=', input.id)
    .where('status', '=', 'received')
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

export async function readDelivery(store: Store, deliveryId: string) {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('webhook_deliveries')
    .selectAll()
    .where('delivery_id', '=', deliveryId)
    .executeTakeFirst();
  return row ?? null;
}

/** An installation's status changed on GitHub: the row follows, with an audit row. Unknown ones are ignored. */
export async function setInstallationStatus(
  store: Store,
  input: RequestContext & {
    externalId: number;
    status: 'active' | 'suspended' | 'removed';
    at?: Date;
  },
): Promise<boolean> {
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const row = await scope
      .selectFrom('installations')
      .select(['id', 'status'])
      .where('forge', '=', 'github')
      .where('external_id', '=', String(input.externalId))
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined || row.status === input.status) return false;
    await scope
      .update('installations', { status: input.status, updated_at: at })
      .where('id', '=', row.id)
      .execute();
    await appendAudit(scope, {
      actorType: 'github',
      action: `installation.${input.status}`,
      targetType: 'installation',
      targetId: row.id,
      before: { status: row.status },
      after: { status: input.status },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at,
    });
    return true;
  });
}

export interface RepositoryFacts {
  externalId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
}

/**
 * Keeps the repositories of the chosen installation current: one row per repository, renamed or made
 * private as GitHub says. A repository of an installation this instance does not have is ignored.
 * Returns how many rows were written.
 */
export async function upsertRepositories(
  store: Store,
  input: { installationExternalId: number; repositories: readonly RepositoryFacts[]; at?: Date },
): Promise<number> {
  if (input.repositories.length === 0) return 0;
  const at = input.at ?? new Date();
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const installation = await scope
    .selectFrom('installations')
    .select('id')
    .where('forge', '=', 'github')
    .where('external_id', '=', String(input.installationExternalId))
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (installation === undefined) return 0;
  await scope
    .insertInto(
      'repositories',
      input.repositories.map((repo) => ({
        installation_id: installation.id,
        external_id: String(repo.externalId),
        full_name: repo.fullName,
        private: repo.private,
        default_branch: repo.defaultBranch ?? 'main',
        created_at: at,
        updated_at: at,
      })),
    )
    .onConflict((conflict) =>
      conflict.columns(['installation_id', 'external_id']).doUpdateSet((eb) => ({
        full_name: eb.ref('excluded.full_name'),
        private: eb.ref('excluded.private'),
        default_branch: eb.ref('excluded.default_branch'),
        updated_at: at,
      })),
    )
    .execute();
  return input.repositories.length;
}
