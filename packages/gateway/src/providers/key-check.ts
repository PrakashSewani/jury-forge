// Is this key good? (provider-model-discovery §1; ADR-0029; the 2026-11-27 spike.)
//
// A `/models` answer proves the key only where the provider checks keys on that route, and
// CommandCode's does not: 200 with no key or a bad key. So the check has two steps:
//   1. `/models` with the real key (done by fetchCatalog; a 401 or 403 already rejected it);
//   2. `/models` again with a made-up key. If that is refused, the route checks keys, and step 1
//      proved this one. If it is answered, the route is public: one minimal authenticated
//      completion on a catalog model decides, and only a 2xx passes.
// The completion sends a fixed word and no repository content, and is capped at 256 output tokens
// (a reasoning model spends tokens thinking before it answers; spike finding 5). The capability
// probe (WP 1-19a) reuses this call's shape.

import { randomBytes } from 'node:crypto';
import type { Egress } from '../egress/index.ts';
import { type Adapter, authHeaders, endpointUrl, modelsUrl } from './adapter.ts';
import { callProvider, isSuccess, statusError } from './call.ts';
import { ProviderError } from './errors.ts';
import type { Endpoint, ListedModel } from './types.ts';

export const CHECK_MAX_OUTPUT_TOKENS = 256;
export const CHECK_TIMEOUT_MS = 30_000;
const MAX_CANDIDATES = 3;
const CHECK_PROMPT = 'Reply with the single word OK.';

export type KeyCheckMethod = 'models' | 'completion' | 'none';

export interface KeyCheckResult {
  /** `models`: the route checks keys. `completion`: it does not, a call decided. `none`: no key to check. */
  method: KeyCheckMethod;
  /** The model the completion used, for the audit trail. */
  model: string | null;
}

export interface VerifyKeyOptions {
  egress: Egress;
  adapter: Adapter;
  key: string | null;
  /** The catalog fetched with this key. */
  models: readonly ListedModel[];
  signal?: AbortSignal;
}

export async function verifyKey(options: VerifyKeyOptions): Promise<KeyCheckResult> {
  const { egress, adapter, key, models, signal } = options;
  if (key === null) return { method: 'none', model: null };

  if (await modelsRouteChecksKeys(options)) return { method: 'models', model: null };

  const candidates = pickCheckModels(models);
  let last: ProviderError | null = null;
  for (const model of candidates) {
    const outcome = await tryCompletion({
      egress,
      adapter,
      key,
      model,
      ...(signal === undefined ? {} : { signal }),
    });
    if (outcome === 'ok') return { method: 'completion', model: model.modelId };
    last = outcome;
    // A refused key or a rate limit is about the key, not the model: the next model cannot change it.
    if (outcome.code === 'provider_auth_failed' || outcome.code === 'provider_rate_limited')
      throw outcome;
  }
  throw new ProviderError(
    'provider_check_failed',
    'The key could not be checked: no catalog model accepted a minimal request.',
    { status: last?.status ?? null },
  );
}

async function modelsRouteChecksKeys(options: VerifyKeyOptions): Promise<boolean> {
  const { egress, adapter, signal } = options;
  const sentinel = `jf-check-${randomBytes(12).toString('hex')}`;
  try {
    const response = await callProvider(egress, modelsUrl(adapter), {
      headers: authHeaders(adapter, sentinel),
      maxBytes: 8 * 1024 * 1024,
      timeoutMs: 20_000,
      ...(signal === undefined ? {} : { signal }),
    });
    return response.status === 401 || response.status === 403;
  } catch (error) {
    // Cannot tell: the completion decides, which is the safe side.
    if (error instanceof ProviderError) return false;
    throw error;
  }
}

const NOT_A_CHAT_MODEL =
  /embed|whisper|tts|dall-?e|moderation|image|audio|realtime|transcribe|rerank|video/i;

/**
 * Up to three models to try. A model the provider says cannot chat, or whose id names another kind
 * of model, is left out unless nothing else is left. The rest are ordered by:
 *   1. the route the check will use, chat, then responses, then messages (spec §3): CommandCode's
 *      Claude models answer on `/messages` only, a request shape this check has not been seen to
 *      work with there, so a model with a chat route always goes first;
 *   2. the price: a known price above zero, cheapest first, then an unknown price, then a free
 *      model, because free tiers (OpenRouter's `:free`) are rate limited, and a 429 here would
 *      read as a problem with a good key;
 *   3. the id, so the choice is the same every time.
 */
export function pickCheckModels(models: readonly ListedModel[]): ListedModel[] {
  const chat = models.filter((m) => m.capabilities.chat !== false);
  const likely = chat.filter((m) => !NOT_A_CHAT_MODEL.test(m.modelId));
  const pool = likely.length > 0 ? likely : chat.length > 0 ? chat : [...models];
  const route = (m: ListedModel): number => ENDPOINT_RANK[routeOf(m)];
  const tier = (m: ListedModel): number => {
    const input = m.prices?.input;
    if (input === null || input === undefined) return 1;
    return Number(input) > 0 ? 0 : 2;
  };
  const price = (m: ListedModel): number => Number(m.prices?.input ?? 0);
  return [...pool]
    .sort(
      (a, b) =>
        route(a) - route(b) ||
        tier(a) - tier(b) ||
        price(a) - price(b) ||
        (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0),
    )
    .slice(0, MAX_CANDIDATES);
}

const ENDPOINT_RANK: Record<Endpoint, number> = { chat: 0, responses: 1, messages: 2 };

function routeOf(model: ListedModel): Endpoint {
  for (const endpoint of ['chat', 'responses', 'messages'] as const) {
    if (model.supportedEndpoints.includes(endpoint)) return endpoint;
  }
  return 'chat';
}

/** The route for a model: chat, then responses, then messages (spec §3), among what the adapter speaks. */
export function checkEndpoint(adapter: Adapter, model: ListedModel): Endpoint {
  if (adapter.wire === 'anthropic_compatible') return 'messages';
  return routeOf(model);
}

interface CompletionInput {
  egress: Egress;
  adapter: Adapter;
  key: string;
  model: ListedModel;
  signal?: AbortSignal;
}

async function tryCompletion(input: CompletionInput): Promise<'ok' | ProviderError> {
  const { egress, adapter, key, model, signal } = input;
  const endpoint = checkEndpoint(adapter, model);
  const url = endpointUrl(adapter, endpoint);
  const headers = { ...authHeaders(adapter, key), 'content-type': 'application/json' };
  // OpenAI's newer models refuse `max_tokens`; most other servers still want it. Try the likelier
  // spelling first and the other once on a 400 or 422.
  const spellings =
    adapter.kind === 'openai'
      ? ['max_completion_tokens', 'max_tokens']
      : ['max_tokens', 'max_completion_tokens'];
  const attempts = endpoint === 'chat' ? spellings : [spellings[0] as string];

  let failure: ProviderError | null = null;
  for (const spelling of attempts) {
    const response = await callProvider(egress, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(completionBody(endpoint, model.modelId, spelling)),
      timeoutMs: CHECK_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (isSuccess(response.status)) return 'ok';
    failure = statusError(response.status, false);
    if (response.status !== 400 && response.status !== 422) return failure;
  }
  return failure as ProviderError;
}

function completionBody(
  endpoint: Endpoint,
  model: string,
  tokenField: string,
): Record<string, unknown> {
  if (endpoint === 'responses') {
    return { model, input: CHECK_PROMPT, max_output_tokens: CHECK_MAX_OUTPUT_TOKENS };
  }
  const messages = [{ role: 'user', content: CHECK_PROMPT }];
  if (endpoint === 'messages') return { model, max_tokens: CHECK_MAX_OUTPUT_TOKENS, messages };
  return { model, messages, [tokenField]: CHECK_MAX_OUTPUT_TOKENS };
}
