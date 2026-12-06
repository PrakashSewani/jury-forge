// Provider kinds, base URLs, and model prices as pure decisions (provider-model-discovery §1, §2,
// §6; ADR-0011; ADR-0030). Nothing here resolves a name or opens a socket.
//
// The API speaks the spec's six *kinds*. The database stores three *wire* kinds
// (`providers.kind`, migration 0003), and the named kinds are told apart by the origin: a stored
// `openai_compatible` provider at `api.openai.com` is the `openai` kind. So the mapping needs no
// extra column and cannot drift from the base URL (data-model.md, "Providers and models").

export const PROVIDER_KINDS = [
  'openai',
  'anthropic',
  'commandcode',
  'openrouter',
  'openai-compatible',
  'local',
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** What `providers.kind` stores: the wire format a provider speaks. */
export const WIRE_KINDS = ['openai_compatible', 'anthropic_compatible', 'local'] as const;
export type WireKind = (typeof WIRE_KINDS)[number];

export function isProviderKind(value: unknown): value is ProviderKind {
  return PROVIDER_KINDS.includes(value as ProviderKind);
}

/** The named hosted kinds and where they live (provider-model-discovery, "Supported provider kinds"). */
const NAMED: Readonly<
  Record<'openai' | 'anthropic' | 'commandcode' | 'openrouter', { baseUrl: string; wire: WireKind }>
> = {
  openai: { baseUrl: 'https://api.openai.com/v1', wire: 'openai_compatible' },
  anthropic: { baseUrl: 'https://api.anthropic.com', wire: 'anthropic_compatible' },
  commandcode: { baseUrl: 'https://api.commandcode.ai/provider/v1', wire: 'openai_compatible' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', wire: 'openai_compatible' },
};

export type BaseUrlRejection =
  | 'not_a_url'
  | 'not_http'
  | 'has_credentials'
  | 'has_query_or_fragment';

export type BaseUrlResult =
  | { ok: true; baseUrl: string; origin: string }
  | { ok: false; reason: BaseUrlRejection };

/**
 * A base URL in its stored form: `http(s)` only, no credentials, query, or fragment, no trailing
 * slash. The origin is `URL.origin` (scheme, host, and a non-default port), which is what the key
 * is bound to and what the egress allowlist names.
 */
export function normalizeBaseUrl(input: string): BaseUrlResult {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: 'not_a_url' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'not_http' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'has_credentials' };
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(text)) {
    return { ok: false, reason: 'has_query_or_fragment' };
  }
  const path = url.pathname.replace(/\/+$/, '');
  return { ok: true, baseUrl: `${url.origin}${path}`, origin: url.origin };
}

export type ProviderRejection =
  | BaseUrlRejection
  | 'base_url_required'
  | 'not_https'
  | 'origin_mismatch';

export type ProviderResolution =
  | { ok: true; kind: ProviderKind; wire: WireKind; baseUrl: string; origin: string }
  | { ok: false; reason: ProviderRejection };

/**
 * What the owner entered (a kind and, except for the named hosted kinds, a base URL) as the
 * provider to store.
 * - `openai`, `commandcode`, and `openrouter` live at one origin: the base URL may be left out, and
 *   one at another origin is refused (`origin_mismatch`; use `openai-compatible` for a gateway).
 * - `anthropic` defaults to Anthropic's API and accepts another HTTPS origin: any Anthropic-compatible
 *   API (AGENTS.md non-negotiable 7).
 * - `openai-compatible` needs a base URL, over HTTPS; one at a named host is that named kind.
 * - `local` needs a base URL; `http` is judged by the egress rule, not here (ADR-0030).
 */
export function resolveProvider(
  kind: ProviderKind,
  baseUrl: string | undefined,
): ProviderResolution {
  const named = kind in NAMED ? NAMED[kind as keyof typeof NAMED] : undefined;
  const entered = baseUrl === undefined || baseUrl.trim() === '' ? named?.baseUrl : baseUrl;
  if (entered === undefined) return { ok: false, reason: 'base_url_required' };
  const normal = normalizeBaseUrl(entered);
  if (!normal.ok) return normal;

  if (kind === 'local') {
    return { ok: true, kind, wire: 'local', baseUrl: normal.baseUrl, origin: normal.origin };
  }
  if (normal.origin.startsWith('http:')) return { ok: false, reason: 'not_https' };
  if (kind === 'openai' || kind === 'commandcode' || kind === 'openrouter') {
    const fixed = NAMED[kind];
    if (normal.origin !== new URL(fixed.baseUrl).origin) {
      return { ok: false, reason: 'origin_mismatch' };
    }
    return { ok: true, kind, wire: fixed.wire, baseUrl: normal.baseUrl, origin: normal.origin };
  }
  const wire: WireKind = kind === 'anthropic' ? 'anthropic_compatible' : 'openai_compatible';
  return {
    ok: true,
    kind: presetOf(wire, normal.origin),
    wire,
    baseUrl: normal.baseUrl,
    origin: normal.origin,
  };
}

/** The kind a stored provider is, from its wire kind and origin. */
export function presetOf(wire: WireKind, origin: string): ProviderKind {
  if (wire === 'local') return 'local';
  if (wire === 'anthropic_compatible') return 'anthropic';
  for (const name of ['openai', 'commandcode', 'openrouter'] as const) {
    if (origin === new URL(NAMED[name].baseUrl).origin) return name;
  }
  return 'openai-compatible';
}

/**
 * A price in the decimal text a provider prints per token (OpenRouter: `"0.00000006"`) as dollars
 * per 1M tokens, as exact decimal text (`"0.06"`): no floating point on the way, so the stored
 * `numeric` is what the provider printed. Null when the text is not a plain non-negative decimal
 * (a variable price is printed as `"-1"`), or needs more than 9 decimals after the shift.
 */
export function perTokenToPerMillion(text: unknown): string | null {
  if (typeof text !== 'string' || !/^\d{1,20}(?:\.\d{1,30})?$/.test(text)) return null;
  const [whole = '0', fraction = ''] = text.split('.');
  const padded = fraction.padEnd(6, '0');
  const shifted = `${whole}${padded.slice(0, 6)}`.replace(/^0+(?=\d)/, '');
  const rest = padded.slice(6).replace(/0+$/, '');
  if (rest.length > 9) return null;
  return rest === '' ? shifted : `${shifted}.${rest}`;
}

/** A catalog older than this is shown as stale: three missed daily refreshes (open to the owner). */
export const CATALOG_STALE_AFTER_MS = 72 * 60 * 60 * 1000;

export type CatalogFreshness = 'never' | 'fresh' | 'stale';

export function catalogFreshness(fetchedAt: Date | null, now: Date): CatalogFreshness {
  if (fetchedAt === null) return 'never';
  return now.getTime() - fetchedAt.getTime() > CATALOG_STALE_AFTER_MS ? 'stale' : 'fresh';
}
