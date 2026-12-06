// Fetching a provider's model list (provider-model-discovery §1 and §2; ADR-0011). One `GET` per
// page through the egress module: no redirect, a time cap, and a size cap sized for the largest
// catalog seen (OpenRouter's was 917 KB on 2026-12-06, close to the egress default of 1 MiB).

import type { Egress } from '../egress/index.ts';
import { type Adapter, authHeaders, modelsUrl } from './adapter.ts';
import { callProvider, isSuccess, parseJson, statusError } from './call.ts';
import { ProviderError } from './errors.ts';
import { dedupeModels, parseModelPage } from './parse-models.ts';
import type { ListedModel } from './types.ts';

export const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
export const CATALOG_TIMEOUT_MS = 20_000;
/** Anthropic's maximum page size; it pages by `after_id`. */
const ANTHROPIC_PAGE_SIZE = 1000;
const MAX_PAGES = 10;

export interface FetchCatalogOptions {
  egress: Egress;
  adapter: Adapter;
  /** The provider key, or null for a `local` server that takes none. */
  key: string | null;
  signal?: AbortSignal;
}

export interface FetchedCatalog {
  models: ListedModel[];
  /** Items the provider listed that were not usable models. */
  skipped: number;
}

/**
 * The models this key can see. An empty list is an error (`provider_empty_catalog`), so a bad answer
 * can never mark every model removed. A 401 or 403 is `provider_auth_failed`; a missing endpoint is
 * `provider_no_models_endpoint` (the MVP rejects such a provider, spec §5).
 */
export async function fetchCatalog(options: FetchCatalogOptions): Promise<FetchedCatalog> {
  const { egress, adapter, key, signal } = options;
  const headers = authHeaders(adapter, key);
  const base = modelsUrl(adapter);
  const paged = adapter.wire === 'anthropic_compatible';

  const all: ListedModel[] = [];
  let skipped = 0;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url: string = paged ? pageUrl(base, cursor) : base;
    const response = await callProvider(egress, url, {
      headers,
      maxBytes: CATALOG_MAX_BYTES,
      timeoutMs: CATALOG_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!isSuccess(response.status)) throw statusError(response.status, true);
    const parsed = parseModelPage(adapter.wire, adapter.kind, parseJson(response));
    all.push(...parsed.models);
    skipped += parsed.skipped;
    if (parsed.nextAfterId === null) break;
    if (parsed.nextAfterId === cursor) {
      throw new ProviderError('provider_bad_response', 'The provider repeated a page of models.');
    }
    cursor = parsed.nextAfterId;
    if (page === MAX_PAGES - 1) {
      throw new ProviderError('provider_bad_response', 'The provider list has too many pages.');
    }
  }
  const models = dedupeModels(all);
  if (models.length === 0) {
    throw new ProviderError(
      'provider_empty_catalog',
      'The provider listed no models for this key.',
    );
  }
  return { models, skipped };
}

function pageUrl(base: string, after: string | null): string {
  const query = new URLSearchParams({ limit: String(ANTHROPIC_PAGE_SIZE) });
  if (after !== null) query.set('after_id', after);
  return `${base}?${query.toString()}`;
}
