import { describe, expect, it } from 'vitest';
import {
  type Binding,
  type CatalogModel,
  daysWords,
  groupModels,
  modelLabel,
  notReadyWords,
  readiness,
  tryFinished,
  validateDays,
  validateTry,
} from './reviewer-model.ts';

const m = (provider: string, id: string, over: Partial<CatalogModel> = {}): CatalogModel => ({
  provider_model_id: `${provider}/${id}`,
  provider_id: provider,
  provider_name: provider,
  model_id: id,
  display_name: null,
  context_window: 128_000,
  max_output: null,
  ...over,
});
const b = (over: Partial<Binding> = {}): Binding => ({
  bindable: false,
  reason: 'never_probed',
  probeable: true,
  ...over,
});

describe('the catalog', () => {
  it('groups by provider, providers and models in order', () => {
    const groups = groupModels([m('Ollama', 'b'), m('Anthropic', 'z'), m('Ollama', 'a')]);
    expect(groups.map((g) => [g.provider, g.models.map((x) => x.model_id)])).toEqual([
      ['Anthropic', ['z']],
      ['Ollama', ['a', 'b']],
    ]);
    expect(groupModels([])).toEqual([]);
  });
  it('labels a model with its name, its id, and its context', () => {
    expect(modelLabel(m('p', 'llama3.1:8b'))).toBe('llama3.1:8b · 128K context');
    expect(modelLabel(m('p', 'gpt-x', { display_name: 'GPT X', context_window: 1_000_000 }))).toBe(
      'GPT X (gpt-x) · 1M context',
    );
    expect(modelLabel(m('p', 'x', { context_window: null }))).toBe('x');
    expect(modelLabel(m('p', 'x', { display_name: 'x' }))).toBe('x · 128K context');
  });
});

describe('readiness', () => {
  it('is ready when any route passed its check', () => {
    expect(
      readiness({ chat: b({ bindable: true, reason: null }), responses: b({ probeable: false }) })
        .state,
    ).toBe('ready');
  });
  it('says what is missing, in words, and what to do', () => {
    expect(readiness(null)).toMatchObject({ state: 'needs_check' });
    expect(readiness({ chat: b() })).toEqual({ state: 'needs_check', words: 'Not checked yet.' });
    expect(readiness({ chat: b({ reason: 'probe_failed' }) }).words).toBe('The last check failed.');
    expect(readiness({ chat: b({ reason: 'probe_stale' }) }).words).toMatch(/new check/);
    expect(readiness({ chat: b({ reason: 'probe_running' }) })).toMatchObject({
      state: 'checking',
    });
  });
  it('is blocked, with no check to run, when the model or its provider is gone, or no route can be checked', () => {
    for (const reason of ['provider_unavailable', 'model_deprecated', 'model_not_found']) {
      expect(readiness({ chat: b({ reason }) }).state).toBe('blocked');
    }
    expect(readiness({ responses: b({ probeable: false }) })).toMatchObject({ state: 'blocked' });
    expect(readiness({})).toMatchObject({ state: 'blocked' });
  });
  it('never shows a code', () => {
    for (const reason of [
      'never_probed',
      'probe_failed',
      'probe_stale',
      'probe_running',
      'brand_new_reason',
    ]) {
      expect(readiness({ chat: b({ reason }) }).words).not.toContain('_');
    }
  });
});

describe('why a dry run could not start', () => {
  it('names the repository case and each reviewer’s reason, without codes', () => {
    expect(notReadyWords('no_bindings', [])).toMatch(/No reviewer is set up/);
    const words = notReadyWords('none_runnable', [
      { slug: 'correctness', decision: 'skip', reason: 'probe_missing' },
    ]);
    expect(words).toContain('correctness: its model has not passed the capability check');
    expect(
      notReadyWords('none_runnable', [{ slug: 'x', decision: 'skip', reason: 'brand_new' }]),
    ).toContain('x: it cannot run');
    expect(
      notReadyWords('none_runnable', [{ slug: 'x', decision: 'run', reason: null }]),
    ).not.toContain('(');
    expect(words).not.toMatch(/probe_missing|none_runnable/);
  });
});

describe('the forms', () => {
  it('checks a repository and a pull request number', () => {
    expect(validateTry('acme/orders', '42')).toEqual({});
    expect(validateTry(' acme/orders ', ' 42 ')).toEqual({});
    expect(validateTry('acme', '42').repo).toBeDefined();
    expect(validateTry('a b/c', '42').repo).toBeDefined();
    for (const pr of ['', '0', '-1', '1.5', 'seven', '1234567890', '07'])
      expect(validateTry('a/b', pr).pr, pr).toBeDefined();
  });
  it('keeps retention to whole days from 1 to 365', () => {
    for (const ok of ['1', '30', '365', ' 7 ']) expect(validateDays(ok), ok).toBeUndefined();
    for (const bad of ['', '0', '366', '1.5', 'a', '-1', '99999'])
      expect(validateDays(bad), bad).toBeDefined();
    expect(daysWords(1)).toBe('1 day');
    expect(daysWords(30)).toBe('30 days');
    expect(daysWords(365)).toBe('365 days (a year)');
  });
  it('knows when a dry run is over', () => {
    expect(['queued', 'running'].map(tryFinished)).toEqual([false, false]);
    expect(['completed', 'failed', 'superseded', 'budget_stopped'].map(tryFinished)).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});
