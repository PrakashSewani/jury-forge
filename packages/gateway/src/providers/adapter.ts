// Per-wire-kind routes, headers, and defaults (provider-model-discovery, "Supported provider
// kinds"). Pure: it builds URLs and header maps and reads nothing.

import type { ProviderKind, WireKind } from '@jury-forge/domain';
import { ProviderError } from './errors.ts';
import type { Endpoint } from './types.ts';

/**
 * The `anthropic-version` the adapter sends. Anthropic documents it as required on every request
 * and shows `2026-10-21` as the current version (platform.claude.com/docs/en/api/versioning,
 * read 2026-12-06). It removes `temperature`, `top_p`, and `top_k`, which this code never sends.
 */
export const ANTHROPIC_VERSION = '2026-10-21';

export interface Adapter {
  wire: WireKind;
  kind: ProviderKind;
  baseUrl: string;
}

/**
 * The API root. `openai_compatible` base URLs already carry their version segment (`…/v1`). The
 * other wire kinds are given as a host (`https://api.anthropic.com`, `http://localhost:11434`), so
 * `/v1` is added unless the operator entered it.
 */
export function apiRoot(adapter: Pick<Adapter, 'wire' | 'baseUrl'>): string {
  if (adapter.wire === 'openai_compatible') return adapter.baseUrl;
  return adapter.baseUrl.endsWith('/v1') ? adapter.baseUrl : `${adapter.baseUrl}/v1`;
}

export function modelsUrl(adapter: Adapter): string {
  return `${apiRoot(adapter)}/models`;
}

export function endpointUrl(adapter: Adapter, endpoint: Endpoint): string {
  const path = { chat: '/chat/completions', responses: '/responses', messages: '/messages' }[
    endpoint
  ];
  return `${apiRoot(adapter)}${path}`;
}

/** What a provider that states no endpoints answers on. */
export function defaultEndpoints(wire: WireKind): Endpoint[] {
  return wire === 'anthropic_compatible' ? ['messages'] : ['chat'];
}

/** The most a header value may hold; a provider key is far shorter. */
const MAX_KEY_LENGTH = 1024;

/** A key that is safe to put in a header: visible ASCII only, so no CR, LF, space, or NUL. */
export function isHeaderSafeKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_KEY_LENGTH && /^[\x21-\x7e]+$/.test(key);
}

export function authHeaders(adapter: Adapter, key: string | null): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (adapter.wire === 'anthropic_compatible') headers['anthropic-version'] = ANTHROPIC_VERSION;
  if (key === null) return headers;
  if (!isHeaderSafeKey(key)) {
    throw new ProviderError('invalid_key_format', 'The key has characters a header cannot carry.');
  }
  if (adapter.wire === 'anthropic_compatible') headers['x-api-key'] = key;
  else headers['authorization'] = `Bearer ${key}`;
  return headers;
}
