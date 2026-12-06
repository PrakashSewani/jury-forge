// `/models` answers, parsed per provider kind (provider-model-discovery §2 and §6). Everything is
// untrusted input: an item that is not what the kind documents is skipped and counted, and a body
// that is not a list at all is `provider_bad_response`. Evidence for each shape, read 2026-12-06:
// - OpenRouter and CommandCode: their live public `/models` (fixtures in `fixtures/`).
// - Anthropic: platform.claude.com/docs/en/api/models/list (paginated by `after_id`/`has_more`).
// - OpenAI and the rest: `{ "object": "list", "data": [{ "id": … }] }`, the shape both live
//   providers above share.

import { type ProviderKind, perTokenToPerMillion } from '@jury-forge/domain';
import { defaultEndpoints } from './adapter.ts';
import { ProviderError } from './errors.ts';
import type { CapabilityClaims, Endpoint, ListedModel, ListedPrices } from './types.ts';

/** More models than any real catalog; a larger answer is refused, not truncated. */
export const MAX_MODELS = 5000;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 256;

export interface ParsedPage {
  models: ListedModel[];
  /** Items that were not usable models. */
  skipped: number;
  /** Anthropic's cursor for the next page, when there is one. */
  nextAfterId: string | null;
}

type Wire = 'openai_compatible' | 'anthropic_compatible' | 'local';

export function parseModelPage(wire: Wire, kind: ProviderKind, body: unknown): ParsedPage {
  const root = asRecord(body);
  const data = root?.['data'];
  if (root === null || !Array.isArray(data)) {
    throw new ProviderError(
      'provider_bad_response',
      'The model list is not in the expected shape.',
    );
  }
  if (data.length > MAX_MODELS) {
    throw new ProviderError(
      'provider_bad_response',
      'The model list is larger than any real catalog.',
    );
  }
  const models: ListedModel[] = [];
  let skipped = 0;
  for (const item of data) {
    const parsed =
      wire === 'anthropic_compatible'
        ? anthropicModel(item)
        : kind === 'openrouter'
          ? openrouterModel(item)
          : kind === 'commandcode'
            ? commandcodeModel(item)
            : openaiModel(item, wire);
    if (parsed === null) skipped += 1;
    else if (parsed !== 'retired') models.push(parsed);
  }
  const nextAfterId =
    wire === 'anthropic_compatible' && root['has_more'] === true ? text(root['last_id']) : null;
  return { models, skipped, nextAfterId };
}

/** The same model twice keeps the first. */
export function dedupeModels(models: readonly ListedModel[]): ListedModel[] {
  const seen = new Set<string>();
  const out: ListedModel[] = [];
  for (const model of models) {
    if (seen.has(model.modelId)) continue;
    seen.add(model.modelId);
    out.push(model);
  }
  return out;
}

function openaiModel(item: unknown, wire: Wire): ListedModel | null {
  const record = asRecord(item);
  const id = text(record?.['id']);
  if (id === null) return null;
  return model(id, { supportedEndpoints: defaultEndpoints(wire) });
}

function commandcodeModel(item: unknown): ListedModel | null {
  const record = asRecord(item);
  const id = text(record?.['id']);
  if (record === null || id === null) return null;
  return model(id, {
    displayName: label(record['name']),
    contextWindow: count(record['context_length']),
    supportedEndpoints: endpointsFrom(
      record['supported_endpoints'],
      defaultEndpoints('openai_compatible'),
    ),
  });
}

function openrouterModel(item: unknown): ListedModel | null {
  const record = asRecord(item);
  const id = text(record?.['id']);
  if (record === null || id === null) return null;
  const architecture = asRecord(record['architecture']);
  const inputModalities = strings(architecture?.['input_modalities']);
  const outputModalities = strings(architecture?.['output_modalities']);
  const parameters = strings(record['supported_parameters']);
  const capabilities: CapabilityClaims = {};
  if (outputModalities !== null) capabilities.chat = outputModalities.includes('text');
  if (inputModalities !== null) capabilities.vision = inputModalities.includes('image');
  if (parameters !== null) {
    capabilities.tools = parameters.includes('tools');
    capabilities.structured_output =
      parameters.includes('structured_outputs') || parameters.includes('response_format');
    capabilities.reasoning = parameters.includes('reasoning');
  }
  return model(id, {
    displayName: label(record['name']),
    contextWindow: count(record['context_length']),
    maxOutput: count(asRecord(record['top_provider'])?.['max_completion_tokens']),
    supportedEndpoints: endpointsFrom(record['endpoints'], defaultEndpoints('openai_compatible')),
    prices: openrouterPrices(asRecord(record['pricing'])),
    capabilities,
  });
}

/**
 * OpenRouter prints dollars per token as decimal text and `"-1"` for a variable price (which
 * becomes unknown). Tiered long-context prices (`overrides`) are not modelled: the base price is
 * used, so an estimate for a very long prompt can be low. Budgets stay token-based (spec §6).
 */
function openrouterPrices(pricing: Record<string, unknown> | null): ListedPrices | null {
  if (pricing === null) return null;
  const prices: ListedPrices = {
    input: perTokenToPerMillion(pricing['prompt']),
    output: perTokenToPerMillion(pricing['completion']),
    cacheRead: perTokenToPerMillion(pricing['input_cache_read']),
    cacheWrite: perTokenToPerMillion(pricing['input_cache_write']),
  };
  return prices.input === null && prices.output === null ? null : prices;
}

function anthropicModel(item: unknown): ListedModel | 'retired' | null {
  const record = asRecord(item);
  const id = text(record?.['id']);
  if (record === null || id === null) return null;
  const lifecycle = record['lifecycle'];
  // A retired model "remains in the catalogue as the historical record" and fails when called.
  if (lifecycle === 'retired') return 'retired';
  const capabilities = asRecord(record['capabilities']);
  const claims: CapabilityClaims = { chat: true };
  const supported = (name: string): boolean | undefined => {
    const value = asRecord(capabilities?.[name])?.['supported'];
    return typeof value === 'boolean' ? value : undefined;
  };
  const structured = supported('structured_outputs');
  if (structured !== undefined) claims.structured_output = structured;
  const vision = supported('image_input');
  if (vision !== undefined) claims.vision = vision;
  const thinking = supported('thinking');
  if (thinking !== undefined) claims.reasoning = thinking;
  return model(id, {
    displayName: label(record['display_name']),
    contextWindow: count(record['max_input_tokens']),
    maxOutput: count(record['max_tokens']),
    supportedEndpoints: ['messages'],
    capabilities: claims,
    lifecycle: lifecycle === 'deprecated' ? 'deprecated' : 'active',
  });
}

function model(id: string, fields: Partial<Omit<ListedModel, 'modelId'>>): ListedModel {
  return {
    modelId: id,
    displayName: fields.displayName ?? null,
    contextWindow: fields.contextWindow ?? null,
    maxOutput: fields.maxOutput ?? null,
    supportedEndpoints: fields.supportedEndpoints ?? ['chat'],
    prices: fields.prices ?? null,
    capabilities: fields.capabilities ?? {},
    lifecycle: fields.lifecycle ?? 'active',
  };
}

/** The routes a provider lists, by the suffix of each path; paths this product does not use are ignored. */
function endpointsFrom(value: unknown, fallback: Endpoint[]): Endpoint[] {
  const paths = strings(value);
  if (paths === null) return fallback;
  const found = new Set<Endpoint>();
  for (const path of paths) {
    if (path.endsWith('/chat/completions')) found.add('chat');
    else if (path.endsWith('/responses')) found.add('responses');
    else if (path.endsWith('/messages')) found.add('messages');
  }
  // The spec's preference order, so the first entry is the default route.
  const ordered = (['chat', 'responses', 'messages'] as const).filter((e) => found.has(e));
  return ordered.length > 0 ? ordered : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    !hasControl(value)
    ? value
    : null;
}

function label(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    !hasControl(value)
    ? value
    : null;
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function count(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2 ** 31 - 1
    ? value
    : null;
}

function strings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((entry): entry is string => typeof entry === 'string');
}
