// The bundled model registry (provider-model-discovery §2 and §6; ADR-0011). It enriches what a
// provider's `/models` returns with limits and capability claims; it never adds a model, and it is
// never fetched: the snapshot ships with the release (no phone-home, AGENTS.md non-negotiable 5).
//
// Precedence for every field is: what the provider printed, then the registry, then unknown (null).
// Prices come from the provider's own list first (pricing source 1), then the registry (source 3).
// An admin price override (source 4) is applied by the store and is never replaced by a refresh.

import { z } from 'zod';
import type { CapabilityClaims, CatalogModel, ListedModel, ListedPrices } from './types.ts';

const Decimal = z.string().regex(/^\d{1,11}(?:\.\d{1,9})?$/);
const Claims = z.strictObject({
  chat: z.boolean().optional(),
  tools: z.boolean().optional(),
  structured_output: z.boolean().optional(),
  vision: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  streaming: z.boolean().optional(),
  embeddings: z.boolean().optional(),
});

export const RegistryEntrySchema = z.strictObject({
  /** The exact model id a provider lists. */
  id: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutput: z.number().int().positive().optional(),
  capabilities: Claims.optional(),
  /** Dollars per 1M tokens. Left out unless the source printed them. */
  prices: z
    .strictObject({
      input: Decimal.nullable(),
      output: Decimal.nullable(),
      cacheRead: Decimal.nullable(),
      cacheWrite: Decimal.nullable(),
    })
    .optional(),
  /** Where the facts were read, and when: every entry has both. */
  source: z.url(),
  verifiedAt: z.iso.date(),
});

export const RegistrySchema = z.strictObject({
  /** Bumps with every change to the entries; recorded on the catalog rows it enriched. */
  version: z.number().int().positive(),
  entries: z.array(RegistryEntrySchema),
});

export type RegistryEntry = z.infer<typeof RegistryEntrySchema>;
export type Registry = z.infer<typeof RegistrySchema>;

export function parseRegistry(value: unknown): Registry {
  const registry = RegistrySchema.parse(value);
  const ids = new Set<string>();
  for (const entry of registry.entries) {
    if (ids.has(entry.id)) throw new Error(`The registry lists ${entry.id} twice.`);
    ids.add(entry.id);
  }
  return registry;
}

/** Enriches a provider's models. Pure: the same inputs give the same catalog. */
export function enrichModels(models: readonly ListedModel[], registry: Registry): CatalogModel[] {
  const byId = new Map(registry.entries.map((entry) => [entry.id, entry]));
  return models.map((model) => enrichModel(model, byId.get(model.modelId), registry.version));
}

function enrichModel(
  model: ListedModel,
  entry: RegistryEntry | undefined,
  registryVersion: number,
): CatalogModel {
  const providerPrices = model.prices;
  if (entry === undefined) {
    return {
      ...model,
      pricingSource: providerPrices === null ? null : 'provider',
      enrichedFrom: null,
    };
  }
  let used = false;
  const fill = <T>(own: T | null, registryValue: T | undefined): T | null => {
    if (own !== null) return own;
    if (registryValue === undefined) return null;
    used = true;
    return registryValue;
  };
  const capabilities: CapabilityClaims = { ...claimsOf(entry.capabilities), ...model.capabilities };
  if (JSON.stringify(capabilities) !== JSON.stringify(model.capabilities)) used = true;

  let prices: ListedPrices | null = providerPrices;
  let pricingSource: CatalogModel['pricingSource'] = providerPrices === null ? null : 'provider';
  if (prices === null && entry.prices !== undefined) {
    prices = entry.prices;
    pricingSource = 'registry';
    used = true;
  }
  return {
    ...model,
    displayName: fill(model.displayName, entry.displayName),
    contextWindow: fill(model.contextWindow, entry.contextWindow),
    maxOutput: fill(model.maxOutput, entry.maxOutput),
    capabilities,
    prices,
    pricingSource,
    enrichedFrom: used ? { registryVersion, entry: entry.id } : null,
  };
}

/** The claims an entry states, without the keys it leaves out. */
function claimsOf(claims: RegistryEntry['capabilities']): CapabilityClaims {
  const out: CapabilityClaims = {};
  for (const [key, value] of Object.entries(claims ?? {})) {
    if (typeof value === 'boolean') out[key as keyof CapabilityClaims] = value;
  }
  return out;
}
