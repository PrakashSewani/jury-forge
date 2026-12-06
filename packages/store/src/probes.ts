// Capability probes: their rows and the binding gate (ADR-0029; provider-model-discovery §2.1, §3;
// WP 1-19a-2). `model_probes` holds one row per probe. A probe is `running` from the moment the
// owner confirms it until the worker finishes it; a probe whose worker died is failed as
// `abandoned` by the sweep, so one crash never blocks the next probe.
//
// The gate is the one rule that matters: a model is bindable only with a `passed` probe for its
// provider, model, endpoint, the current probe version, and the current SDK version, and while the
// endpoints the model offers are the ones it was probed against. Anything else says why not.
//
// Nothing here holds a key. A report is stored as the codes and numbers the probe produced: no
// response body, header, or provider message ever reaches it.

import { appendAudit } from './audit.ts';
import type { Json } from './db.generated.ts';
import { instanceOrgId } from './origin.ts';
import type { Actor, RequestContext } from './setup.ts';
import type { Store, TenantScope } from './store.ts';

/** A probe still `running` after this long is abandoned: 19 calls at the 60 s cap, with margin. */
export const PROBE_STALE_AFTER_MS = 30 * 60 * 1000;

export type ProbeStatus = 'running' | 'passed' | 'failed';

export class ProbeStoreError extends Error {
  override name = 'ProbeStoreError';
}

/** A probe is already running; one at a time spares the provider's rate limit and the budget. */
export class ProbeRunningError extends ProbeStoreError {
  override name = 'ProbeRunningError';
}

export class ProbeModelNotFoundError extends ProbeStoreError {
  override name = 'ProbeModelNotFoundError';
}

export class ProbeNotFoundError extends ProbeStoreError {
  override name = 'ProbeNotFoundError';
}

export interface ProbeRow {
  id: string;
  providerModelId: string;
  endpoint: string;
  probeVersion: number;
  sdkVersion: string;
  status: ProbeStatus;
  chosenMode: string | null;
  /** The report's modes, reason, and the endpoints the model offered when it was probed. */
  results: Record<string, unknown> | null;
  reasoningShare: number | null;
  cacheReadSeen: boolean | null;
  tokensUsed: number;
  triggeredBy: string;
  actorId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface StartProbe extends RequestContext {
  providerModelId: string;
  endpoint: string;
  probeVersion: number;
  sdkVersion: string;
  /** `owner` for a probe the owner asked for; later `reprobe` and `bind`. */
  triggeredBy: string;
  actor: Actor;
  /** Facts for the audit row: the estimate the owner saw. */
  audit?: Record<string, Json>;
  /** Runs inside the same transaction, once the row exists: where the job is enqueued. */
  inTransaction?: (tx: Store, probe: ProbeRow) => Promise<void>;
  at?: Date;
}

/**
 * Starts a probe: refuses a model that is not there, or a probe while another runs (after sweeping
 * the abandoned ones), then writes a `running` row and an audit row in one transaction.
 */
export async function startProbe(store: Store, input: StartProbe): Promise<ProbeRow> {
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    // Serialise starts: the check and the insert below must not interleave with another start.
    const org = await tx.instance
      .selectFrom('orgs')
      .select('id')
      .where('id', '=', orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    void org;
    await sweepIn(scope, at);
    const model = await scope
      .selectFrom('provider_models')
      .innerJoin('providers', (join) =>
        join
          .onRef('providers.id', '=', 'provider_models.provider_id')
          .onRef('providers.org_id', '=', 'provider_models.org_id'),
      )
      .select([
        'provider_models.id as id',
        'provider_models.status as model_status',
        'providers.status as provider_status',
      ])
      .where('provider_models.id', '=', input.providerModelId)
      .where('providers.deleted_at', 'is', null)
      .executeTakeFirst();
    if (model === undefined) throw new ProbeModelNotFoundError('No such model.');
    const running = await scope
      .selectFrom('model_probes')
      .select('id')
      .where('status', '=', 'running')
      .executeTakeFirst();
    if (running !== undefined) throw new ProbeRunningError('A probe is already running.');
    const row = await scope
      .insertInto('model_probes', {
        provider_model_id: input.providerModelId,
        endpoint: input.endpoint,
        probe_version: input.probeVersion,
        sdk_version: input.sdkVersion,
        status: 'running',
        triggered_by: input.triggeredBy,
        actor_id: input.actor.id ?? null,
        started_at: at,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const probe = toProbe(row);
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'provider.probe_started',
      targetType: 'provider_model',
      targetId: input.providerModelId,
      after: {
        probe_id: probe.id,
        endpoint: input.endpoint,
        probe_version: input.probeVersion,
        sdk_version: input.sdkVersion,
        triggered_by: input.triggeredBy,
        ...(input.audit ?? {}),
      },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at,
    });
    await input.inTransaction?.(tx, probe);
    return probe;
  });
}

export interface FinishProbe {
  probeId: string;
  status: 'passed' | 'failed';
  chosenMode: string | null;
  /** Codes and numbers only; see the module note. */
  results: Record<string, Json>;
  reasoningShare: number | null;
  cacheReadSeen: boolean | null;
  tokensUsed: number;
  /** A failed probe's reason, for the audit row. */
  reason: string | null;
  at?: Date;
}

/** Records the report of a running probe. A probe that is no longer running is left as it is. */
export async function finishProbe(store: Store, input: FinishProbe): Promise<ProbeRow | null> {
  const at = input.at ?? new Date();
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    const existing = await scope
      .selectFrom('model_probes')
      .selectAll()
      .where('id', '=', input.probeId)
      .forUpdate()
      .executeTakeFirst();
    if (existing === undefined) throw new ProbeNotFoundError('No such probe.');
    if (existing.status !== 'running') return null;
    const row = await scope
      .update('model_probes', {
        status: input.status,
        chosen_mode: input.status === 'passed' ? input.chosenMode : null,
        mode_results: JSON.stringify(input.results),
        reasoning_share: input.reasoningShare,
        cache_read_seen: input.cacheReadSeen,
        tokens_used: Math.max(0, Math.round(input.tokensUsed)),
        finished_at: at,
      })
      .where('id', '=', input.probeId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendAudit(scope, {
      actorType: 'system',
      actorId: null,
      action: 'provider.probe_finished',
      targetType: 'provider_model',
      targetId: existing.provider_model_id,
      after: {
        probe_id: input.probeId,
        status: input.status,
        mode: input.status === 'passed' ? input.chosenMode : null,
        reason: input.reason,
        tokens_used: Math.round(input.tokensUsed),
      },
      at,
    });
    return toProbe(row);
  });
}

/** Fails probes still `running` after PROBE_STALE_AFTER_MS: their worker is gone. Returns how many. */
export async function sweepAbandonedProbes(store: Store, at: Date = new Date()): Promise<number> {
  const orgId = await instanceOrgId(store);
  return store.transaction(async (tx) => sweepIn(tx.forOrg(orgId), at));
}

async function sweepIn(scope: TenantScope, at: Date): Promise<number> {
  const cutoff = new Date(at.getTime() - PROBE_STALE_AFTER_MS);
  const stale = await scope
    .selectFrom('model_probes')
    .select(['id', 'provider_model_id'])
    .where('status', '=', 'running')
    .where('started_at', '<', cutoff)
    .forUpdate()
    .execute();
  for (const probe of stale) {
    await scope
      .update('model_probes', {
        status: 'failed',
        chosen_mode: null,
        mode_results: JSON.stringify({ reason: 'abandoned', modes: [] }),
        finished_at: at,
      })
      .where('id', '=', probe.id)
      .execute();
    await appendAudit(scope, {
      actorType: 'system',
      actorId: null,
      action: 'provider.probe_finished',
      targetType: 'provider_model',
      targetId: probe.provider_model_id,
      after: {
        probe_id: probe.id,
        status: 'failed',
        mode: null,
        reason: 'abandoned',
        tokens_used: 0,
      },
      at,
    });
  }
  return stale.length;
}

export interface ProbeModel {
  id: string;
  providerId: string;
  /** The catalog id the provider knows it by. */
  modelId: string;
  status: 'available' | 'removed';
  supportedEndpoints: string[];
  /** Tokens, or null when neither the provider nor the registry says. */
  contextWindow: number | null;
}

/** A catalog model by the provider's own id (the API's `:modelId`), for a live provider. */
export async function findModel(
  store: Store,
  providerId: string,
  modelId: string,
): Promise<ProbeModel | null> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('provider_models')
    .select(['id', 'provider_id', 'model_id', 'status', 'supported_endpoints', 'context_window'])
    .where('provider_id', '=', providerId)
    .where('model_id', '=', modelId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    status: row.status as 'available' | 'removed',
    supportedEndpoints: row.supported_endpoints,
    contextWindow: row.context_window,
  };
}

/** A model by its row id, for the probe job. */
export async function readProbeModel(store: Store, id: string): Promise<ProbeModel | null> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('provider_models')
    .select(['id', 'provider_id', 'model_id', 'status', 'supported_endpoints', 'context_window'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    status: row.status as 'available' | 'removed',
    supportedEndpoints: row.supported_endpoints,
    contextWindow: row.context_window,
  };
}

export async function readProbe(store: Store, probeId: string): Promise<ProbeRow | null> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('model_probes')
    .selectAll()
    .where('id', '=', probeId)
    .executeTakeFirst();
  return row === undefined ? null : toProbe(row);
}

/** A model's probes, newest first. */
export async function listProbes(store: Store, providerModelId: string): Promise<ProbeRow[]> {
  const orgId = await instanceOrgId(store);
  const rows = await store
    .forOrg(orgId)
    .selectFrom('model_probes')
    .selectAll()
    .where('provider_model_id', '=', providerModelId)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return rows.map(toProbe);
}

export interface CurrentVersions {
  probeVersion: number;
  sdkVersion: string;
}

export type GateReason =
  | 'model_not_found'
  | 'model_deprecated'
  | 'provider_unavailable'
  | 'endpoint_not_supported'
  | 'never_probed'
  | 'probe_running'
  | 'probe_failed'
  | 'probe_stale';

export type GateResult =
  | { bindable: true; probeId: string; mode: string; reason: null }
  | { bindable: false; reason: GateReason; probeId: string | null; mode: null };

/**
 * Whether a model can be bound on an endpoint (spec §3). It must be in the catalog and available, its
 * provider live and not disabled, the endpoint one it offers, and the latest finished probe for that
 * endpoint must have passed at the current probe and SDK versions against the endpoints it offers now.
 */
export async function checkBindable(
  store: Store,
  input: { providerModelId: string; endpoint: string; current: CurrentVersions },
): Promise<GateResult> {
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const model = await scope
    .selectFrom('provider_models')
    .innerJoin('providers', (join) =>
      join
        .onRef('providers.id', '=', 'provider_models.provider_id')
        .onRef('providers.org_id', '=', 'provider_models.org_id'),
    )
    .select([
      'provider_models.status as model_status',
      'provider_models.supported_endpoints as endpoints',
      'providers.status as provider_status',
      'providers.deleted_at as deleted_at',
    ])
    .where('provider_models.id', '=', input.providerModelId)
    .executeTakeFirst();
  const no = (reason: GateReason, probeId: string | null = null): GateResult => ({
    bindable: false,
    reason,
    probeId,
    mode: null,
  });
  if (model === undefined || model.deleted_at !== null) return no('model_not_found');
  if (model.model_status !== 'available') return no('model_deprecated');
  if (model.provider_status === 'disabled') return no('provider_unavailable');
  if (!model.endpoints.includes(input.endpoint)) return no('endpoint_not_supported');

  const probes = await scope
    .selectFrom('model_probes')
    .selectAll()
    .where('provider_model_id', '=', input.providerModelId)
    .where('endpoint', '=', input.endpoint)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(5)
    .execute();
  const latest = probes[0];
  if (latest === undefined) return no('never_probed');
  if (latest.status === 'running') return no('probe_running', latest.id);
  if (latest.status === 'failed') return no('probe_failed', latest.id);
  if (
    latest.probe_version !== input.current.probeVersion ||
    latest.sdk_version !== input.current.sdkVersion ||
    !sameEndpoints(latest.mode_results, model.endpoints)
  ) {
    return no('probe_stale', latest.id);
  }
  return { bindable: true, probeId: latest.id, mode: latest.chosen_mode as string, reason: null };
}

/** The endpoints the model offered when it was probed, against the ones it offers now. */
function sameEndpoints(results: Json | null, now: readonly string[]): boolean {
  const recorded = (results as { supported_endpoints?: unknown } | null)?.supported_endpoints;
  if (!Array.isArray(recorded)) return false;
  return (
    recorded.length === now.length && [...recorded].sort().join(',') === [...now].sort().join(',')
  );
}

type ProbeSelect = {
  id: string;
  provider_model_id: string;
  endpoint: string;
  probe_version: number;
  sdk_version: string;
  status: string;
  chosen_mode: string | null;
  mode_results: Json | null;
  reasoning_share: number | null;
  cache_read_seen: boolean | null;
  tokens_used: number;
  triggered_by: string;
  actor_id: string | null;
  started_at: Date;
  finished_at: Date | null;
};

function toProbe(row: ProbeSelect): ProbeRow {
  return {
    id: row.id,
    providerModelId: row.provider_model_id,
    endpoint: row.endpoint,
    probeVersion: row.probe_version,
    sdkVersion: row.sdk_version,
    status: row.status as ProbeStatus,
    chosenMode: row.chosen_mode,
    results: (row.mode_results ?? null) as Record<string, unknown> | null,
    reasoningShare: row.reasoning_share,
    cacheReadSeen: row.cache_read_seen,
    tokensUsed: row.tokens_used,
    triggeredBy: row.triggered_by,
    actorId: row.actor_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}
