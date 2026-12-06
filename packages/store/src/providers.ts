// Providers and their model catalogs (provider-model-discovery §1 to §3, §6; ADR-0011; WP 1-19).
//
// - A provider and its sealed key are written together with its first catalog, in one transaction
//   with its audit row: if anything fails, nothing is stored (spec §1: "an invalid key stores
//   nothing"). The key is sealed by the caller under the master key with a context that names the
//   org, the provider, and its origin, so a ciphertext copied to another provider or origin does not
//   open (spec §4: "a key cannot be reused against a different base URL").
// - `refreshCatalog` is the one place a catalog changes. A model that leaves the list is marked
//   `removed` (the API says "deprecated"), never deleted, so reviewers and history keep pointing at
//   it; a refresh never switches a binding. An empty list is refused, so a bad answer cannot remove
//   every model. An admin-set price is never overwritten.
// - Nothing here holds a key in the clear, and no audit row carries one.

import type { WireKind } from '@jury-forge/domain';
import { sql } from 'kysely';
import { appendAudit } from './audit.ts';
import type { Json } from './db.generated.ts';
import type { SealedRecord } from './key-probe.ts';
import { instanceOrgId } from './origin.ts';
import type { Actor, RequestContext } from './setup.ts';
import type { Store, TenantScope } from './store.ts';

const MODEL_CHUNK = 400;

export type ProviderStatus = 'active' | 'degraded' | 'configuration_error' | 'disabled';
export type PricingSourceStored = 'provider' | 'registry' | 'admin';

/** What the seal context of a provider key names (spec §4). */
export function providerKeyContext(
  orgId: string,
  providerId: string,
  allowedOrigin: string,
): string {
  return `${orgId}/provider_api_key/${providerId}/${allowedOrigin}`;
}

export class ProviderStoreError extends Error {
  override name = 'ProviderStoreError';
}

/** A live provider already has this name. */
export class ProviderNameTakenError extends ProviderStoreError {
  override name = 'ProviderNameTakenError';
}

export class ProviderNotFoundError extends ProviderStoreError {
  override name = 'ProviderNotFoundError';
}

/** A catalog with no models is never stored; the provider's answer is what is wrong. */
export class EmptyCatalogError extends ProviderStoreError {
  override name = 'EmptyCatalogError';
}

/** One model as the store takes it: the gateway's enriched catalog entry, in the store's own terms. */
export interface CatalogEntry {
  modelId: string;
  displayName: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  supportedEndpoints: readonly string[];
  /** Dollars per 1M tokens as exact decimal text. */
  prices: {
    input: string | null;
    output: string | null;
    cacheRead: string | null;
    cacheWrite: string | null;
  } | null;
  capabilities: object;
  lifecycle: 'active' | 'deprecated';
  pricingSource: PricingSourceStored | null;
  enrichedFrom: { registryVersion: number } | null;
}

export interface ProviderRow {
  id: string;
  kind: WireKind;
  name: string;
  baseUrl: string;
  allowedOrigin: string;
  /** The addresses a `local` provider was pinned to (ADR-0030); null for every other kind. */
  pinnedAddresses: string[] | null;
  hasKey: boolean;
  status: ProviderStatus;
  createdAt: Date;
  lastVerifiedAt: Date | null;
  catalogFetchedAt: Date | null;
  /** The safe code of the last failed refresh; null when the last one succeeded. */
  lastRefreshError: string | null;
  deletedAt: Date | null;
}

export interface ModelRow {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  inputPrice: string | null;
  outputPrice: string | null;
  cacheReadPrice: string | null;
  cacheWritePrice: string | null;
  priceUpdatedAt: Date | null;
  pricingSource: PricingSourceStored | null;
  capabilities: Record<string, unknown>;
  supportedEndpoints: string[];
  lifecycle: 'active' | 'deprecated';
  registryVersion: number | null;
  status: 'available' | 'removed';
  firstSeenAt: Date;
  lastSeenAt: Date;
  removedAt: Date | null;
}

const PROVIDER_COLUMNS = [
  'id',
  'kind',
  'name',
  'base_url',
  'allowed_origin',
  'secret_id',
  'status',
  'created_at',
  'last_verified_at',
  'catalog_fetched_at',
  'last_refresh_error',
  'deleted_at',
] as const;

/** `inet[]` read as text, so the driver's array parsing cannot matter. */
const PINNED = sql<
  string[] | null
>`(select array_agg(host(a) order by a) from unnest(pinned_addresses) as a)`.as('pinned');

export interface CreateProvider extends RequestContext {
  wire: WireKind;
  name: string;
  baseUrl: string;
  allowedOrigin: string;
  /** The addresses the `local` host resolved to (ADR-0030); null for every other wire kind. */
  pinnedAddresses: readonly string[] | null;
  /**
   * Seals the key once the provider's id exists, with the context given; null when the provider
   * takes no key. The store never sees the key in the clear.
   */
  sealKey: ((context: string) => SealedRecord) | null;
  models: readonly CatalogEntry[];
  actor: Actor;
  /** Facts for the audit row (the check method, the pinned addresses). Never the key. */
  audit?: Record<string, Json>;
  at?: Date;
}

export async function createProvider(store: Store, input: CreateProvider): Promise<ProviderRow> {
  if (input.models.length === 0) throw new EmptyCatalogError('A provider needs a catalog.');
  if ((input.wire === 'local') !== (input.pinnedAddresses !== null)) {
    throw new ProviderStoreError('Only a local provider has pinned addresses, and it always does.');
  }
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const taken = await scope
      .selectFrom('providers')
      .select('id')
      .where('name', '=', input.name)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (taken !== undefined) throw new ProviderNameTakenError('A provider has this name.');

    let providerId: string;
    try {
      const row = await scope
        .insertInto('providers', {
          kind: input.wire,
          name: input.name,
          base_url: input.baseUrl,
          allowed_origin: input.allowedOrigin,
          pinned_addresses: input.pinnedAddresses === null ? null : [...input.pinnedAddresses],
          status: 'active',
          last_verified_at: at,
          catalog_fetched_at: at,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      providerId = row.id;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ProviderNameTakenError('A provider has this name.');
      throw error;
    }

    if (input.sealKey !== null) {
      const sealed = input.sealKey(providerKeyContext(orgId, providerId, input.allowedOrigin));
      const secret = await scope
        .insertInto('secrets', {
          kind: 'provider_api_key',
          ciphertext: sealed.ciphertext,
          wrapped_dek: sealed.wrappedDek,
          key_id: sealed.keyId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await scope
        .update('providers', { secret_id: secret.id })
        .where('id', '=', providerId)
        .execute();
    }

    await insertModels(scope, providerId, input.models, at);
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'provider.added',
      targetType: 'provider',
      targetId: providerId,
      after: {
        name: input.name,
        kind: input.wire,
        base_url: input.baseUrl,
        allowed_origin: input.allowedOrigin,
        pinned_addresses: input.pinnedAddresses === null ? null : [...input.pinnedAddresses],
        has_key: input.sealKey !== null,
        models: input.models.length,
        ...(input.audit ?? {}),
      },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at,
    });
    const created = await readProviderIn(scope, providerId);
    if (created === null) throw new ProviderStoreError('The provider was not stored.');
    return created;
  });
}

/** Live providers, oldest first. */
export async function listProviders(store: Store): Promise<ProviderRow[]> {
  const orgId = await instanceOrgId(store);
  const rows = await store
    .forOrg(orgId)
    .selectFrom('providers')
    .select([...PROVIDER_COLUMNS, PINNED])
    .where('deleted_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map(toProvider);
}

export async function readProvider(store: Store, providerId: string): Promise<ProviderRow | null> {
  const orgId = await instanceOrgId(store);
  return readProviderIn(store.forOrg(orgId), providerId);
}

async function readProviderIn(scope: TenantScope, providerId: string): Promise<ProviderRow | null> {
  const row = await scope
    .selectFrom('providers')
    .select([...PROVIDER_COLUMNS, PINNED])
    .where('id', '=', providerId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? null : toProvider(row);
}

/** The sealed key, and what its seal context names, for the gateway to open just before a call. */
export async function readProviderKey(
  store: Store,
  providerId: string,
): Promise<{ sealed: SealedRecord; context: string } | null> {
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const provider = await scope
    .selectFrom('providers')
    .select(['allowed_origin', 'secret_id'])
    .where('id', '=', providerId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (provider === undefined || provider.secret_id === null) return null;
  const secret = await scope
    .selectFrom('secrets')
    .select(['ciphertext', 'wrapped_dek', 'key_id'])
    .where('id', '=', provider.secret_id)
    .where('kind', '=', 'provider_api_key')
    .executeTakeFirst();
  if (secret === undefined) return null;
  return {
    sealed: { ciphertext: secret.ciphertext, wrappedDek: secret.wrapped_dek, keyId: secret.key_id },
    context: providerKeyContext(orgId, providerId, provider.allowed_origin),
  };
}

export async function listProviderModels(store: Store, providerId: string): Promise<ModelRow[]> {
  const orgId = await instanceOrgId(store);
  const rows = await store
    .forOrg(orgId)
    .selectFrom('provider_models')
    .selectAll()
    .where('provider_id', '=', providerId)
    .orderBy('model_id')
    .execute();
  return rows.map(toModel);
}

export interface RefreshCatalog extends RequestContext {
  providerId: string;
  models: readonly CatalogEntry[];
  actor: Actor;
  /** `manual` refreshes are always audited; `cron` ones only when something changed. */
  trigger: 'manual' | 'cron';
  at?: Date;
}

export interface ReviewerRef {
  id: string;
  slug: string;
  name: string;
}

export interface RefreshResult {
  added: string[];
  /** Models whose facts or price changed. */
  changed: string[];
  /** Models that left the list this time. */
  removed: string[];
  /** Models that were removed before and are listed again. */
  returned: string[];
  unchanged: number;
  /** Active reviewers whose current version names a removed model; now `configuration_error`. */
  affectedReviewers: ReviewerRef[];
  /** The provider was `degraded` and this refresh cleared it. */
  recovered: boolean;
}

export async function refreshCatalog(store: Store, input: RefreshCatalog): Promise<RefreshResult> {
  if (input.models.length === 0) throw new EmptyCatalogError('An empty catalog is never stored.');
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const provider = await scope
      .selectFrom('providers')
      .select(['id', 'status'])
      .where('id', '=', input.providerId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (provider === undefined) throw new ProviderNotFoundError('No such provider.');

    const existingRows = await scope
      .selectFrom('provider_models')
      .selectAll()
      .where('provider_id', '=', input.providerId)
      .execute();
    const existing = new Map(existingRows.map((row) => [row.model_id, toModel(row)]));

    const result: RefreshResult = {
      added: [],
      changed: [],
      removed: [],
      returned: [],
      unchanged: 0,
      affectedReviewers: [],
      recovered: provider.status === 'degraded',
    };
    const incoming = new Set<string>();
    const fresh: CatalogEntry[] = [];
    const touched: string[] = [];
    for (const entry of input.models) {
      if (incoming.has(entry.modelId)) continue;
      incoming.add(entry.modelId);
      const row = existing.get(entry.modelId);
      if (row === undefined) {
        fresh.push(entry);
        result.added.push(entry.modelId);
        continue;
      }
      const wasRemoved = row.status === 'removed';
      const differs = differences(row, entry);
      if (!wasRemoved && !differs) {
        result.unchanged += 1;
        touched.push(row.id);
        continue;
      }
      await scope
        .update('provider_models', updateValues(row, entry, at))
        .where('id', '=', row.id)
        .execute();
      if (wasRemoved) result.returned.push(entry.modelId);
      else result.changed.push(entry.modelId);
    }
    await insertModels(scope, input.providerId, fresh, at);
    for (let i = 0; i < touched.length; i += MODEL_CHUNK) {
      await scope
        .update('provider_models', { last_seen_at: at })
        .where('id', 'in', touched.slice(i, i + MODEL_CHUNK))
        .execute();
    }

    const gone = [...existing.values()].filter(
      (row) => row.status === 'available' && !incoming.has(row.modelId),
    );
    if (gone.length > 0) {
      for (let i = 0; i < gone.length; i += MODEL_CHUNK) {
        await scope
          .update('provider_models', { status: 'removed', removed_at: at })
          .where(
            'id',
            'in',
            gone.slice(i, i + MODEL_CHUNK).map((row) => row.id),
          )
          .execute();
      }
      result.removed = gone.map((row) => row.modelId);
      result.affectedReviewers = await flagAffectedReviewers(
        scope,
        gone.map((row) => row.id),
      );
    }

    await scope
      .update('providers', {
        catalog_fetched_at: at,
        last_refresh_error: null,
        ...(result.recovered ? { status: 'active' as const } : {}),
      })
      .where('id', '=', input.providerId)
      .execute();

    const changedAnything =
      result.added.length + result.changed.length + result.removed.length + result.returned.length >
        0 || result.recovered;
    if (input.trigger === 'manual' || changedAnything) {
      await appendAudit(scope, {
        actorType: input.actor.type,
        actorId: input.actor.id ?? null,
        action: 'provider.catalog_refreshed',
        targetType: 'provider',
        targetId: input.providerId,
        after: {
          trigger: input.trigger,
          models: incoming.size,
          added: result.added.length,
          changed: result.changed.length,
          removed: result.removed,
          returned: result.returned.length,
          affected_reviewers: result.affectedReviewers.map((r) => r.slug),
          recovered: result.recovered,
        },
        ip: input.ip ?? null,
        requestId: input.requestId ?? null,
        at,
      });
    }
    return result;
  });
}

export interface RefreshFailure extends RequestContext {
  providerId: string;
  /** A taxonomy code (`provider_unreachable`), never a message from the provider. */
  code: string;
  actor: Actor;
  trigger: 'manual' | 'cron';
  at?: Date;
}

/**
 * A refresh that failed: the provider is `degraded` and keeps its last catalog (spec §1). A
 * provider that is disabled or has a configuration error keeps that status.
 */
export async function recordRefreshFailure(store: Store, input: RefreshFailure): Promise<void> {
  const at = input.at ?? new Date();
  await store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const provider = await scope
      .selectFrom('providers')
      .select(['status'])
      .where('id', '=', input.providerId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (provider === undefined) return;
    await scope
      .update('providers', {
        last_refresh_error: input.code,
        ...(provider.status === 'active' ? { status: 'degraded' as const } : {}),
      })
      .where('id', '=', input.providerId)
      .execute();
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'provider.refresh_failed',
      targetType: 'provider',
      targetId: input.providerId,
      after: { trigger: input.trigger, code: input.code, status_was: provider.status },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at,
    });
  });
}

/** Models per provider by state, for the provider list. */
export async function providerModelCounts(
  store: Store,
): Promise<Map<string, { available: number; removed: number }>> {
  const orgId = await instanceOrgId(store);
  const rows = await store
    .forOrg(orgId)
    .selectFrom('provider_models')
    .select(['provider_id', 'status', sql<string>`count(*)`.as('n')])
    .groupBy(['provider_id', 'status'])
    .execute();
  const counts = new Map<string, { available: number; removed: number }>();
  for (const row of rows) {
    const entry = counts.get(row.provider_id) ?? { available: 0, removed: 0 };
    if (row.status === 'available') entry.available = Number(row.n);
    else entry.removed = Number(row.n);
    counts.set(row.provider_id, entry);
  }
  return counts;
}

export interface ProviderAction extends RequestContext {
  providerId: string;
  actor: Actor;
  at?: Date;
}

/** The key (or the server) was checked and works: `last_verified_at` moves. */
export async function markProviderVerified(
  store: Store,
  input: ProviderAction & { detail?: Record<string, Json> },
): Promise<void> {
  await changeProvider(store, input, 'provider.verified', async (scope, _row, at) => {
    await scope
      .update('providers', { last_verified_at: at })
      .where('id', '=', input.providerId)
      .execute();
    return { before: null, after: { ...(input.detail ?? {}) } };
  });
}

export async function renameProvider(
  store: Store,
  input: ProviderAction & { name: string },
): Promise<void> {
  try {
    await changeProvider(store, input, 'provider.renamed', async (scope, row) => {
      const taken = await scope
        .selectFrom('providers')
        .select('id')
        .where('name', '=', input.name)
        .where('deleted_at', 'is', null)
        .where('id', '<>', input.providerId)
        .executeTakeFirst();
      if (taken !== undefined) throw new ProviderNameTakenError('A provider has this name.');
      await scope
        .update('providers', { name: input.name })
        .where('id', '=', input.providerId)
        .execute();
      return { before: { name: row.name }, after: { name: input.name } };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ProviderNameTakenError('A provider has this name.');
    throw error;
  }
}

/**
 * Disables a provider, or enables a disabled one: back to `degraded` when its last refresh failed,
 * else `active`. A provider that is not disabled cannot be "enabled".
 */
export async function setProviderStatus(
  store: Store,
  input: ProviderAction & { status: 'active' | 'disabled' },
): Promise<ProviderStatus> {
  let result: ProviderStatus = input.status;
  await changeProvider(
    store,
    input,
    input.status === 'disabled' ? 'provider.disabled' : 'provider.enabled',
    async (scope, row) => {
      if (input.status === 'active' && row.status !== 'disabled') {
        throw new ProviderStoreError('The provider is not disabled.');
      }
      result =
        input.status === 'active' && row.last_refresh_error !== null ? 'degraded' : input.status;
      await scope
        .update('providers', { status: result })
        .where('id', '=', input.providerId)
        .execute();
      return { before: { status: row.status }, after: { status: result } };
    },
  );
  return result;
}

/**
 * Replaces the provider's key. The new key is sealed with the same context (the origin never
 * changes); the old secret row is deleted in the same transaction, so no old ciphertext is kept.
 */
export async function rotateProviderKey(
  store: Store,
  input: ProviderAction & {
    sealKey: (context: string) => SealedRecord;
    audit?: Record<string, Json>;
  },
): Promise<void> {
  await changeProvider(store, input, 'provider.key_rotated', async (scope, row, at, orgId) => {
    const sealed = input.sealKey(providerKeyContext(orgId, input.providerId, row.allowed_origin));
    const secret = await scope
      .insertInto('secrets', {
        kind: 'provider_api_key',
        ciphertext: sealed.ciphertext,
        wrapped_dek: sealed.wrappedDek,
        key_id: sealed.keyId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await scope
      .update('providers', { secret_id: secret.id, last_verified_at: at })
      .where('id', '=', input.providerId)
      .execute();
    if (row.secret_id !== null) {
      await scope.deleteFrom('secrets').where('id', '=', row.secret_id).execute();
    }
    return {
      before: { has_key: row.secret_id !== null },
      after: { has_key: true, ...(input.audit ?? {}) },
    };
  });
}

/**
 * A soft delete: the row and its models stay for history, the name is free, the key is deleted, and
 * the active reviewers that named one of its models become `configuration_error`.
 */
export async function deleteProvider(
  store: Store,
  input: ProviderAction,
): Promise<{ affectedReviewers: ReviewerRef[] }> {
  let affected: ReviewerRef[] = [];
  await changeProvider(store, input, 'provider.deleted', async (scope, row, at) => {
    const models = await scope
      .selectFrom('provider_models')
      .select('id')
      .where('provider_id', '=', input.providerId)
      .execute();
    affected = await flagAffectedReviewers(
      scope,
      models.map((m) => m.id),
    );
    await scope
      .update('providers', { deleted_at: at, status: 'disabled', secret_id: null })
      .where('id', '=', input.providerId)
      .execute();
    if (row.secret_id !== null) {
      await scope.deleteFrom('secrets').where('id', '=', row.secret_id).execute();
    }
    return {
      before: { name: row.name, status: row.status },
      after: { affected_reviewers: affected.map((r) => r.slug) },
    };
  });
  return { affectedReviewers: affected };
}

export interface ProviderRefusal extends RequestContext {
  action: string;
  actor: Actor;
  providerId?: string | null;
  /** Safe facts only: a code, an origin, addresses. Never a key or a provider's message. */
  after: Record<string, Json>;
  at?: Date;
}

/** An action that was refused or failed: kept in the audit log, outside any other transaction. */
export async function recordProviderRefusal(store: Store, input: ProviderRefusal): Promise<void> {
  const orgId = await instanceOrgId(store);
  await store.transaction(async (tx) => {
    await appendAudit(tx.forOrg(orgId), {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: input.action,
      targetType: 'provider',
      targetId: input.providerId ?? null,
      after: input.after,
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      ...(input.at === undefined ? {} : { at: input.at }),
    });
  });
}

type LockedProvider = {
  id: string;
  name: string;
  status: string;
  allowed_origin: string;
  secret_id: string | null;
  last_refresh_error: string | null;
};

/** Locks the live provider, runs the change, and audits it in the same transaction. */
async function changeProvider(
  store: Store,
  input: ProviderAction,
  action: string,
  change: (
    scope: TenantScope,
    row: LockedProvider,
    at: Date,
    orgId: string,
  ) => Promise<{ before: Record<string, Json> | null; after: Record<string, Json> }>,
): Promise<void> {
  const at = input.at ?? new Date();
  await store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const row = await scope
      .selectFrom('providers')
      .select(['id', 'name', 'status', 'allowed_origin', 'secret_id', 'last_refresh_error'])
      .where('id', '=', input.providerId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new ProviderNotFoundError('No such provider.');
    const { before, after } = await change(scope, row, at, orgId);
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action,
      targetType: 'provider',
      targetId: input.providerId,
      before,
      after,
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at,
    });
  });
}

/**
 * Active reviewers whose current version (the highest activated one) names one of these models
 * become `configuration_error` (spec §3). A binding is never switched.
 */
async function flagAffectedReviewers(
  scope: TenantScope,
  removedModelIds: readonly string[],
): Promise<ReviewerRef[]> {
  if (removedModelIds.length === 0) return [];
  const rows = await scope
    .selectFrom('reviewers')
    .select(['id', 'slug', 'name'])
    .where('status', '=', 'active')
    .where(
      sql<boolean>`exists (
        select 1 from reviewer_versions rv
        where rv.org_id = reviewers.org_id and rv.reviewer_id = reviewers.id
          and rv.provider_model_id = any(${removedModelIds as string[]}::uuid[])
          and rv.version = (
            select max(rv2.version) from reviewer_versions rv2
            where rv2.org_id = rv.org_id and rv2.reviewer_id = rv.reviewer_id
              and rv2.activated_at is not null
          )
      )`,
    )
    .execute();
  if (rows.length === 0) return [];
  await scope
    .update('reviewers', { status: 'configuration_error' })
    .where(
      'id',
      'in',
      rows.map((row) => row.id),
    )
    .execute();
  return rows;
}

async function insertModels(
  scope: TenantScope,
  providerId: string,
  entries: readonly CatalogEntry[],
  at: Date,
): Promise<void> {
  for (let i = 0; i < entries.length; i += MODEL_CHUNK) {
    const chunk = entries.slice(i, i + MODEL_CHUNK);
    await scope
      .insertInto(
        'provider_models',
        chunk.map((entry) => ({
          provider_id: providerId,
          model_id: entry.modelId,
          ...modelValues(entry),
          ...(entry.prices === null ? {} : { price_updated_at: at }),
          source: 'provider',
          status: 'available' as const,
          first_seen_at: at,
          last_seen_at: at,
        })),
      )
      .execute();
  }
}

/** The columns a catalog entry fills, without the price bookkeeping. */
function modelValues(entry: CatalogEntry) {
  return {
    display_name: entry.displayName,
    context_window: entry.contextWindow,
    max_output: entry.maxOutput,
    input_price: entry.prices?.input ?? null,
    output_price: entry.prices?.output ?? null,
    cache_read_price: entry.prices?.cacheRead ?? null,
    cache_write_price: entry.prices?.cacheWrite ?? null,
    pricing_source: entry.prices === null ? null : entry.pricingSource,
    // Sent as JSON text so that it stays one JSON value.
    capabilities: JSON.stringify(entry.capabilities),
    supported_endpoints: [...entry.supportedEndpoints],
    lifecycle: entry.lifecycle,
    registry_version: entry.enrichedFrom?.registryVersion ?? null,
  };
}

function updateValues(row: ModelRow, entry: CatalogEntry, at: Date) {
  const values = modelValues(entry);
  const base = {
    ...values,
    status: 'available' as const,
    removed_at: null,
    last_seen_at: at,
  };
  // An admin price is the owner's word (spec §6): a refresh never replaces it.
  if (row.pricingSource === 'admin') {
    const {
      input_price: _a,
      output_price: _b,
      cache_read_price: _c,
      cache_write_price: _d,
      pricing_source: _e,
      ...rest
    } = base;
    return rest;
  }
  return pricesDiffer(row, entry)
    ? { ...base, price_updated_at: entry.prices === null ? null : at }
    : base;
}

/** Whether the stored row differs from the entry in anything a refresh writes. */
function differences(row: ModelRow, entry: CatalogEntry): boolean {
  if (
    row.displayName !== entry.displayName ||
    row.contextWindow !== entry.contextWindow ||
    row.maxOutput !== entry.maxOutput ||
    row.lifecycle !== entry.lifecycle ||
    row.registryVersion !== (entry.enrichedFrom?.registryVersion ?? null) ||
    row.supportedEndpoints.join(',') !== entry.supportedEndpoints.join(',') ||
    JSON.stringify(sortKeys(row.capabilities)) !== JSON.stringify(sortKeys(entry.capabilities))
  ) {
    return true;
  }
  return row.pricingSource === 'admin' ? false : pricesDiffer(row, entry);
}

function pricesDiffer(row: ModelRow, entry: CatalogEntry): boolean {
  const next = entry.prices;
  const pairs: [string | null, string | null | undefined][] = [
    [row.inputPrice, next?.input],
    [row.outputPrice, next?.output],
    [row.cacheReadPrice, next?.cacheRead],
    [row.cacheWritePrice, next?.cacheWrite],
  ];
  const sourceNext = next === null ? null : entry.pricingSource;
  return (
    row.pricingSource !== sourceNext || pairs.some(([a, b]) => decimal(a) !== decimal(b ?? null))
  );
}

/** `0.060000000` and `0.06` are the same price. */
function decimal(value: string | null): string | null {
  if (value === null) return null;
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

function sortKeys(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '23505';
}

type ProviderSelect = {
  id: string;
  kind: string;
  name: string;
  base_url: string;
  allowed_origin: string;
  secret_id: string | null;
  status: string;
  created_at: Date;
  last_verified_at: Date | null;
  catalog_fetched_at: Date | null;
  last_refresh_error: string | null;
  deleted_at: Date | null;
  pinned: string[] | null;
};

function toProvider(row: ProviderSelect): ProviderRow {
  return {
    id: row.id,
    kind: row.kind as WireKind,
    name: row.name,
    baseUrl: row.base_url,
    allowedOrigin: row.allowed_origin,
    pinnedAddresses: row.pinned,
    hasKey: row.secret_id !== null,
    status: row.status as ProviderStatus,
    createdAt: row.created_at,
    lastVerifiedAt: row.last_verified_at,
    catalogFetchedAt: row.catalog_fetched_at,
    lastRefreshError: row.last_refresh_error,
    deletedAt: row.deleted_at,
  };
}

type ModelSelect = {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output: number | null;
  input_price: string | null;
  output_price: string | null;
  cache_read_price: string | null;
  cache_write_price: string | null;
  price_updated_at: Date | null;
  pricing_source: string | null;
  capabilities: Json;
  supported_endpoints: string[];
  lifecycle: string;
  registry_version: number | null;
  status: string;
  first_seen_at: Date;
  last_seen_at: Date;
  removed_at: Date | null;
};

function toModel(row: ModelSelect): ModelRow {
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    displayName: row.display_name,
    contextWindow: row.context_window,
    maxOutput: row.max_output,
    inputPrice: row.input_price,
    outputPrice: row.output_price,
    cacheReadPrice: row.cache_read_price,
    cacheWritePrice: row.cache_write_price,
    priceUpdatedAt: row.price_updated_at,
    pricingSource: row.pricing_source as PricingSourceStored | null,
    capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
    supportedEndpoints: row.supported_endpoints,
    lifecycle: row.lifecycle as 'active' | 'deprecated',
    registryVersion: row.registry_version,
    status: row.status as 'available' | 'removed',
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    removedAt: row.removed_at,
  };
}
