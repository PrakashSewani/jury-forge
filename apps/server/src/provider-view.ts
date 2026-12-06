// The provider API's JSON (provider-model-discovery §7; WP 1-19-2), in the spec's words over the
// store's own: the six kinds, `deprecated` for a model that left the list, and `catalog`, `registry`,
// `manual`, or `unknown` for where a price came from. Keys never appear here: `has_key` only.

import { catalogFreshness, type ProviderKind, presetOf } from '@jury-forge/domain';
import type { ModelRow, ProviderRow } from '@jury-forge/store';

export interface ProviderView {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  allowed_origin: string;
  /** A `local` provider's pinned addresses (ADR-0030); null for every other kind. */
  pinned_addresses: string[] | null;
  /** A `local` provider over plain HTTP: code and prompts cross the network unencrypted. */
  plain_http: boolean;
  has_key: boolean;
  status: ProviderRow['status'];
  last_verified_at: string | null;
  created_at: string;
  catalog: {
    fetched_at: string | null;
    freshness: 'never' | 'fresh' | 'stale';
    last_error: string | null;
  };
  models: { available: number; deprecated: number };
}

export function providerView(
  row: ProviderRow,
  counts: { available: number; removed: number } | undefined,
  now: Date,
): ProviderView {
  return {
    id: row.id,
    name: row.name,
    kind: presetOf(row.kind, row.allowedOrigin),
    base_url: row.baseUrl,
    allowed_origin: row.allowedOrigin,
    pinned_addresses: row.pinnedAddresses,
    plain_http: row.kind === 'local' && row.allowedOrigin.startsWith('http:'),
    has_key: row.hasKey,
    status: row.status,
    last_verified_at: row.lastVerifiedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    catalog: {
      fetched_at: row.catalogFetchedAt?.toISOString() ?? null,
      freshness: catalogFreshness(row.catalogFetchedAt, now),
      last_error: row.lastRefreshError,
    },
    models: { available: counts?.available ?? 0, deprecated: counts?.removed ?? 0 },
  };
}

export interface ModelView {
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output: number | null;
  /** Dollars per 1M tokens, or null: shown as "cost unknown", never as a made-up figure. */
  input_price: string | null;
  output_price: string | null;
  cache_read_price: string | null;
  cache_write_price: string | null;
  price_updated_at: string | null;
  pricing_source: 'catalog' | 'registry' | 'manual' | 'unknown';
  capabilities: Record<string, unknown>;
  supported_endpoints: string[];
  /** `deprecated`: it left the provider's list, or the provider says it is deprecated. */
  status: 'available' | 'deprecated';
  /** The provider's own lifecycle word. */
  lifecycle: 'active' | 'deprecated';
  /** The bundled registry filled a gap, and which release of it. */
  registry_version: number | null;
  first_seen_at: string;
  last_seen_at: string;
  removed_at: string | null;
}

const PRICING_WORDS = {
  provider: 'catalog',
  registry: 'registry',
  admin: 'manual',
} as const;

export function modelView(row: ModelRow): ModelView {
  return {
    model_id: row.modelId,
    display_name: row.displayName,
    context_window: row.contextWindow,
    max_output: row.maxOutput,
    input_price: trimDecimal(row.inputPrice),
    output_price: trimDecimal(row.outputPrice),
    cache_read_price: trimDecimal(row.cacheReadPrice),
    cache_write_price: trimDecimal(row.cacheWritePrice),
    price_updated_at: row.priceUpdatedAt?.toISOString() ?? null,
    pricing_source: row.pricingSource === null ? 'unknown' : PRICING_WORDS[row.pricingSource],
    capabilities: row.capabilities,
    supported_endpoints: row.supportedEndpoints,
    status: row.status === 'removed' ? 'deprecated' : 'available',
    lifecycle: row.lifecycle,
    registry_version: row.registryVersion,
    first_seen_at: row.firstSeenAt.toISOString(),
    last_seen_at: row.lastSeenAt.toISOString(),
    removed_at: row.removedAt?.toISOString() ?? null,
  };
}

/** `0.060000000` is `0.06`; `1000000.000000000` is `1000000`. */
export function trimDecimal(value: string | null): string | null {
  if (value === null || !value.includes('.')) return value;
  return value.replace(/0+$/, '').replace(/\.$/, '');
}
