// What the gateway knows about a provider's models (provider-model-discovery §2). These are plain
// facts parsed from a `/models` answer; the store and the API shape them further.

/** The route a model answers on (spec §2 `supportedEndpoints`; §3 prefers chat, then responses, then messages). */
export type Endpoint = 'chat' | 'responses' | 'messages';
export const ENDPOINTS: readonly Endpoint[] = ['chat', 'responses', 'messages'];

/** Prices in dollars per 1M tokens, as exact decimal text (domain `perTokenToPerMillion`). */
export interface ListedPrices {
  input: string | null;
  output: string | null;
  cacheRead: string | null;
  cacheWrite: string | null;
}

/**
 * What a provider (or the registry) claims a model can do. A key is present only when the source
 * said so; structured output and auth are verified by the capability probe, never by this
 * (ADR-0029).
 */
export interface CapabilityClaims {
  chat?: boolean;
  tools?: boolean;
  structured_output?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  streaming?: boolean;
  embeddings?: boolean;
}

export interface ListedModel {
  modelId: string;
  displayName: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  /** Never empty: what the provider stated, or the adapter's default for the wire kind. */
  supportedEndpoints: Endpoint[];
  /** The provider's own prices, when its `/models` carries them (pricing source 1); else null. */
  prices: ListedPrices | null;
  capabilities: CapabilityClaims;
  /** `deprecated` is still callable; `retired` models are not listed at all. */
  lifecycle: 'active' | 'deprecated';
}

export type PricingSource = 'provider' | 'registry' | 'admin';

/** A listed model after enrichment from the bundled registry (spec §2, "Model catalog"). */
export interface CatalogModel extends ListedModel {
  /** Where `prices` came from; null when unknown ("cost unknown"). */
  pricingSource: PricingSource | null;
  /** `registry` when the bundled snapshot filled a gap; null when the provider's answer was all there is. */
  enrichedFrom: { registryVersion: number; entry: string } | null;
}
