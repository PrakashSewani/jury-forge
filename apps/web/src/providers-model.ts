// What the Providers page knows without a browser: the API's shapes, the add form's rules (the same ones the server
// applies, so a mistake is caught before the request and in the same words), and how numbers and dates are shown.
// A price the provider did not give is "cost unknown", never a made-up figure.

export type ProviderKind =
  | 'openai'
  | 'anthropic'
  | 'commandcode'
  | 'openrouter'
  | 'openai-compatible'
  | 'local';

export interface ProviderView {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  allowed_origin: string;
  pinned_addresses: string[] | null;
  plain_http: boolean;
  has_key: boolean;
  status: 'active' | 'disabled' | string;
  last_verified_at: string | null;
  created_at: string;
  catalog: {
    fetched_at: string | null;
    freshness: 'never' | 'fresh' | 'stale';
    last_error: string | null;
  };
  models: { available: number; deprecated: number };
}

export interface ModelView {
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output: number | null;
  input_price: string | null;
  output_price: string | null;
  pricing_source: 'catalog' | 'registry' | 'manual' | 'unknown';
  supported_endpoints: string[];
  status: 'available' | 'deprecated';
}

export interface RefreshSummary {
  added: number;
  changed: number;
  deprecated: string[];
  returned: number;
  unchanged: number;
  affected_reviewers: { slug: string; name: string }[];
  recovered: boolean;
}

export const KINDS: { value: ProviderKind; label: string; hint: string }[] = [
  { value: 'openai', label: 'OpenAI', hint: 'api.openai.com' },
  { value: 'anthropic', label: 'Anthropic', hint: 'api.anthropic.com' },
  { value: 'openrouter', label: 'OpenRouter', hint: 'openrouter.ai' },
  { value: 'commandcode', label: 'Command Code', hint: 'api.commandcode.ai' },
  {
    value: 'openai-compatible',
    label: 'Other OpenAI-compatible',
    hint: 'Any HTTPS server that speaks the OpenAI API',
  },
  {
    value: 'local',
    label: 'Local model server',
    hint: 'Ollama, vLLM, LM Studio, on your own network',
  },
];

/** A kind with no fixed host needs the address typed. */
export const needsBaseUrl = (kind: ProviderKind): boolean =>
  kind === 'openai-compatible' || kind === 'local';
/** A local server may take no key; every other kind needs one. */
export const needsKey = (kind: ProviderKind): boolean => kind !== 'local';

export const NAME_MAX = 64;
export const KEY_MAX = 1024;

export interface AddForm {
  kind: ProviderKind;
  name: string;
  base_url: string;
  api_key: string;
}
export type AddErrors = Partial<Record<keyof AddForm, string>>;

export function validateAdd(form: AddForm): AddErrors {
  const errors: AddErrors = {};
  const name = form.name.trim();
  if (name === '') errors.name = 'Give it a name you will recognise in a list.';
  else if (name.length > NAME_MAX) errors.name = `Use at most ${NAME_MAX} characters.`;
  if (needsBaseUrl(form.kind) && form.base_url.trim() === '') {
    errors.base_url = 'Enter the server’s address, for example https://models.example.com/v1.';
  } else if (form.base_url.trim().length > 2048) {
    errors.base_url = 'That address is too long.';
  }
  if (needsKey(form.kind) && form.api_key === '')
    errors.api_key = 'Paste the API key. It is stored encrypted and never shown again.';
  else if (form.api_key.length > KEY_MAX) errors.api_key = 'That is too long to be a key.';
  return errors;
}

/** The request body for the API: a blank optional field is left out. */
export function addBody(form: AddForm): Record<string, string> {
  const body: Record<string, string> = { kind: form.kind, name: form.name.trim() };
  if (form.base_url.trim() !== '') body['base_url'] = form.base_url.trim();
  if (form.api_key !== '') body['api_key'] = form.api_key;
  return body;
}

export function formatTokens(value: number | null): string {
  if (value === null) return 'unknown';
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (value >= 1_000) return `${trim(value / 1_000)}K`;
  return String(value);
}
const trim = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''));

/** Dollars per million tokens, as the API sent them. Null is "cost unknown". */
export function formatPrice(input: string | null, output: string | null): string {
  if (input === null && output === null) return 'cost unknown';
  const side = (value: string | null) => (value === null ? '?' : `$${Number(value).toString()}`);
  return `${side(input)} in · ${side(output)} out per 1M`;
}

export const PRICING_SOURCE: Record<ModelView['pricing_source'], string> = {
  catalog: 'from the provider',
  registry: 'from the bundled price list',
  manual: 'entered by the owner',
  unknown: 'not known',
};

/** "just now", "5 minutes ago", "3 days ago"; a date more than 60 days old is shown as a date. */
export function formatWhen(iso: string | null, now: Date): string {
  if (iso === null) return 'never';
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return 'unknown';
  const seconds = Math.round((now.getTime() - then.getTime()) / 1000);
  if (seconds < 0) return 'just now';
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days <= 60) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return then.toISOString().slice(0, 10);
}

export function describeRefresh(r: RefreshSummary): string {
  const parts: string[] = [];
  if (r.added > 0) parts.push(`${r.added} new`);
  if (r.changed > 0) parts.push(`${r.changed} changed`);
  if (r.deprecated.length > 0) parts.push(`${r.deprecated.length} no longer offered`);
  const head =
    parts.length === 0
      ? `No change in ${r.returned} models.`
      : `${r.returned} models: ${parts.join(', ')}.`;
  const reviewers =
    r.affected_reviewers.length > 0
      ? ` Reviewers using a model that left: ${r.affected_reviewers.map((x) => x.name).join(', ')}.`
      : '';
  return `${head}${reviewers}`;
}
