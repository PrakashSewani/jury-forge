// The daily catalogue refresh (provider-model-discovery §1 and §3; job-pipeline.md; WP 1-28a). A cron
// tick enqueues one `provider.refresh` job for each live provider, spread across the following hour by a
// hash of the provider's id, so a provider is never asked at the same minute as the others and one
// operator's key is never a burst. Each job fetches the provider's models and stores the difference: a
// model that left the list marks the reviewers that used it `configuration_error` (a binding is never
// switched), and a provider that cannot be reached is marked `degraded` with the last catalogue kept.
// A cron refresh is audited only when something changed (the store's rule).

import { createHash } from 'node:crypto';
import type { JobHandler, JobQueue, JobSpec, TenantJobPayload } from '@jury-forge/contracts';
import type { MasterKey } from '@jury-forge/crypto';
import {
  type Egress,
  type EgressRule,
  enrichModels,
  fetchCatalog,
  ProviderError,
  REGISTRY_SNAPSHOT,
} from '@jury-forge/gateway';
import {
  instanceOrgId,
  listProviders,
  type RefreshResult,
  readProvider,
  recordRefreshFailure,
  refreshCatalog,
  type Store,
} from '@jury-forge/store';
import {
  adapterOf,
  egressForRule,
  openProviderKey,
  ProviderKeyUnreadableError,
  ruleOf,
} from './provider-access.ts';

export const CATALOG_CRON_TASK = 'cron:catalog-refresh';
/** 03:17 UTC every day: off the hour, when providers' own maintenance windows tend to be. */
export const CATALOG_CRON = '17 3 * * *';
export const REFRESH_TASK = 'provider.refresh';
export const STAGGER_WINDOW_SECONDS = 3600;

export interface RefreshJobPayload extends TenantJobPayload {
  provider_id: string;
}

/** Seconds after the tick this provider's refresh runs: stable for a provider, spread across the hour. */
export function staggerSeconds(providerId: string): number {
  return (
    Number.parseInt(createHash('sha256').update(providerId).digest('hex').slice(0, 8), 16) %
    STAGGER_WINDOW_SECONDS
  );
}

export interface CatalogCronDeps {
  store: Store;
  queue: Pick<JobQueue<Store>, 'enqueue'>;
  now?: () => number;
}

/** The cron handler: one staggered job for each provider that is not disabled or deleted. */
export function catalogCronHandler(deps: CatalogCronDeps): JobHandler<unknown> {
  return async () => {
    const orgId = await instanceOrgId(deps.store);
    const now = deps.now?.() ?? Date.now();
    for (const provider of await listProviders(deps.store)) {
      if (provider.status === 'disabled' || provider.deletedAt !== null) continue;
      const spec: JobSpec<RefreshJobPayload> = {
        task: REFRESH_TASK,
        payload: { org_id: orgId, provider_id: provider.id },
        // One refresh of a provider at a time, and a second tick's job replaces one not yet started.
        serialKey: `provider:${provider.id}:refresh`,
        coalesce: true,
        runAt: new Date(now + staggerSeconds(provider.id) * 1000),
        maxAttempts: 2,
      };
      await deps.queue.enqueue(spec);
    }
  };
}

export interface RefreshJobDeps {
  store: Store;
  masterKey: MasterKey;
  proxyUrl?: string | null;
  /** Builds the egress for one rule; defaults to the real module. Tests pass a fake network. */
  egressFor?: (rule: EgressRule) => Egress;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const SYSTEM = { type: 'system', id: null } as const;

export function refreshJobHandler(deps: RefreshJobDeps): JobHandler<RefreshJobPayload> {
  return async (payload) => {
    await refreshProvider(deps, payload.provider_id);
  };
}

/** Refreshes one provider's catalogue as the system. Returns what changed, or null when nothing ran. */
export async function refreshProvider(
  deps: RefreshJobDeps,
  providerId: string,
): Promise<RefreshResult | null> {
  const provider = await readProvider(deps.store, providerId);
  if (provider === null || provider.status === 'disabled' || provider.deletedAt !== null)
    return null;

  let key: string | null;
  try {
    key = await openProviderKey(deps.store, deps.masterKey, provider);
  } catch (error) {
    if (error instanceof ProviderKeyUnreadableError) {
      deps.log?.('error', `catalog refresh: the key of provider ${provider.id} does not open.`);
      return null;
    }
    throw error;
  }
  const rule = ruleOf(provider);
  const egress = deps.egressFor?.(rule) ?? egressForRule(rule, deps.proxyUrl ?? null);
  try {
    let models: Awaited<ReturnType<typeof fetchCatalog>>['models'];
    try {
      models = (await fetchCatalog({ egress, adapter: adapterOf(provider), key })).models;
    } catch (error) {
      if (error instanceof ProviderError) {
        // The provider keeps its last catalogue and is marked degraded; tomorrow's tick tries again.
        await recordRefreshFailure(deps.store, {
          providerId: provider.id,
          code: error.code,
          actor: SYSTEM,
          trigger: 'cron',
        });
        deps.log?.('warn', `catalog refresh: provider ${provider.id} failed (${error.code}).`);
        return null;
      }
      throw error;
    }
    const result = await refreshCatalog(deps.store, {
      providerId: provider.id,
      models: enrichModels(models, REGISTRY_SNAPSHOT),
      actor: SYSTEM,
      trigger: 'cron',
    });
    if (result.removed.length > 0) {
      deps.log?.(
        'info',
        `catalog refresh: provider ${provider.id} dropped ${result.removed.length} model(s); ${result.affectedReviewers.length} reviewer(s) need attention.`,
      );
    }
    return result;
  } finally {
    await egress.close();
  }
}
