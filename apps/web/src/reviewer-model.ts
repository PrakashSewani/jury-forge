// What the Reviewer and Settings pages know without a browser: the API's shapes, the catalog grouped for a choice, whether
// the chosen model is ready (its capability check), the words for why a dry run could not start, and the retention rule.
// A model is only ever chosen from the catalog; nothing here accepts a model name as text.

export interface CatalogModel {
  provider_model_id: string;
  provider_id: string;
  provider_name: string;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output: number | null;
}

export interface ReviewerJson {
  id: string;
  slug: string;
  name: string;
  status: string;
  versions: number;
  version: null | {
    number: number;
    instructions: string | null;
    created_at: string | null;
    created_by: string | null;
    model: null | {
      provider_model_id: string;
      provider_id: string;
      provider_name: string;
      model_id: string;
      display_name: string | null;
      context_window: number | null;
      status: string;
    };
  };
}

export interface ReviewerResponse {
  reviewer: ReviewerJson | null;
  models: CatalogModel[];
  limits: { max_instructions: number };
}

export interface Binding {
  bindable: boolean;
  reason: string | null;
  probeable: boolean;
}

/** Providers in order, each with its models by id; one select with a group for each provider. */
export function groupModels(
  models: readonly CatalogModel[],
): { provider: string; models: CatalogModel[] }[] {
  const groups = new Map<string, CatalogModel[]>();
  for (const m of models) groups.set(m.provider_name, [...(groups.get(m.provider_name) ?? []), m]);
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, list]) => ({
      provider,
      models: list.sort((a, b) => a.model_id.localeCompare(b.model_id)),
    }));
}

export function modelLabel(
  m: Pick<CatalogModel, 'model_id' | 'display_name' | 'context_window'>,
): string {
  const name =
    m.display_name !== null && m.display_name !== m.model_id
      ? `${m.display_name} (${m.model_id})`
      : m.model_id;
  if (m.context_window === null) return name;
  const k =
    m.context_window >= 1_000_000
      ? `${m.context_window / 1_000_000}M`
      : `${Math.round(m.context_window / 1000)}K`;
  return `${name} · ${k} context`;
}

const REASON_WORDS: Record<string, string> = {
  never_probed: 'Not checked yet.',
  probe_running: 'The check is running.',
  probe_failed: 'The last check failed.',
  probe_stale: 'It needs a new check: the checker or the model list changed since the last one.',
  provider_unavailable: 'Its provider is disabled.',
  model_deprecated: 'The provider no longer offers it.',
  model_not_found: 'It is not in a provider’s catalog.',
  endpoint_not_supported: 'It does not offer the route the check uses.',
};

export type Readiness =
  | { state: 'ready'; words: string }
  | { state: 'checking'; words: string }
  | { state: 'needs_check'; words: string }
  | { state: 'blocked'; words: string };

/** Whether the model can run, from its capability check on each route it offers (the probe API's `binding`). */
export function readiness(binding: Record<string, Binding> | null): Readiness {
  if (binding === null) return { state: 'needs_check', words: 'Not checked yet.' };
  const entries = Object.values(binding);
  if (entries.some((b) => b.bindable))
    return { state: 'ready', words: 'Ready: its capability check passed.' };
  const reasons = entries.map((b) => b.reason ?? '');
  if (reasons.includes('probe_running'))
    return { state: 'checking', words: REASON_WORDS['probe_running'] as string };
  for (const blocked of ['provider_unavailable', 'model_deprecated', 'model_not_found']) {
    if (reasons.includes(blocked))
      return { state: 'blocked', words: REASON_WORDS[blocked] as string };
  }
  const probeable = entries.filter((b) => b.probeable);
  if (probeable.length === 0)
    return { state: 'blocked', words: 'None of the routes it offers can be checked yet.' };
  const first = probeable.find((b) => b.reason !== null)?.reason ?? 'never_probed';
  return { state: 'needs_check', words: REASON_WORDS[first] ?? 'It needs a capability check.' };
}

const ROUTE_REASON_WORDS: Record<string, string> = {
  no_model: 'no model is chosen',
  model_unavailable: 'its model is not available',
  probe_missing: 'its model has not passed the capability check',
  provider_unavailable: 'its provider is not available',
  reviewer_archived: 'it is archived',
  binding_disabled: 'it is switched off for this repository',
  budget_blocked: 'a budget is used up',
};

/** Why a dry run could not start, from the router's answer. The router's codes never reach the page. */
export function notReadyWords(
  fallback: string,
  reviewers: { slug: string; decision: string; reason: string | null }[],
): string {
  const why = reviewers
    .filter((r) => r.decision !== 'run')
    .map(
      (r) =>
        `${r.slug}: ${r.reason === null ? 'it cannot run' : (ROUTE_REASON_WORDS[r.reason] ?? 'it cannot run')}`,
    );
  const head =
    fallback === 'no_bindings'
      ? 'No reviewer is set up for this repository yet. Choose a model above and save.'
      : 'The reviewer cannot run on this repository yet.';
  return why.length === 0 ? head : `${head} (${why.join('; ')})`;
}

export const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export function validateTry(repo: string, pr: string): { repo?: string; pr?: string } {
  const errors: { repo?: string; pr?: string } = {};
  if (!REPO.test(repo.trim())) errors.repo = 'Write it as owner/name, for example acme/orders.';
  if (!/^[1-9]\d{0,8}$/.test(pr.trim()))
    errors.pr = 'Enter the pull request’s number, for example 42.';
  return errors;
}

export const MIN_DAYS = 1;
export const MAX_DAYS = 365;
export function validateDays(text: string): string | undefined {
  if (!/^\d{1,4}$/.test(text.trim()))
    return `Enter a whole number of days, from ${MIN_DAYS} to ${MAX_DAYS}.`;
  const n = Number(text);
  return n < MIN_DAYS || n > MAX_DAYS
    ? `Keep it between ${MIN_DAYS} and ${MAX_DAYS} days.`
    : undefined;
}
export const daysWords = (n: number): string =>
  n === 1 ? '1 day' : n % 365 === 0 && n > 0 ? `${n} days (a year)` : `${n} days`;

export interface TryResultJson {
  turn_id: string;
  session_id: string;
  status: string;
  stop_reason: string | null;
  repo: string;
  pr_number: number;
  head_sha: string | null;
  tokens: number;
  summary: string | null;
  coverage_line: string | null;
  clean_wording: string | null;
  findings: {
    path: string;
    line: number;
    severity: string;
    category: string;
    title: string;
    body: string;
    evidence: string;
    confidence: number;
  }[];
  suppressed: { path: string; line: number; title: string; reason: string }[];
  counts: {
    proposed: number;
    grounded: number;
    suppressed: number;
    dropped: number;
    merged: number;
  } | null;
}

export const tryFinished = (status: string): boolean => !['queued', 'running'].includes(status);
