import { describe, expect, it } from 'vitest';
import {
  addBody,
  describeRefresh,
  formatPrice,
  formatTokens,
  formatWhen,
  KINDS,
  needsBaseUrl,
  needsKey,
  validateAdd,
} from './providers-model.ts';

const form = (over: Partial<Parameters<typeof validateAdd>[0]> = {}) => ({
  kind: 'openai' as const,
  name: 'OpenAI',
  base_url: '',
  api_key: 'sk-test',
  ...over,
});

describe('the add form', () => {
  it('accepts a hosted provider with a name and a key', () => {
    expect(validateAdd(form())).toEqual({});
  });
  it('needs an address only for a kind with no fixed host, and a key for every kind but local', () => {
    expect(KINDS.filter((k) => needsBaseUrl(k.value)).map((k) => k.value)).toEqual([
      'openai-compatible',
      'local',
    ]);
    expect(KINDS.filter((k) => !needsKey(k.value)).map((k) => k.value)).toEqual(['local']);
    expect(validateAdd(form({ kind: 'openai-compatible' })).base_url).toMatch(/address/);
    expect(
      validateAdd(form({ kind: 'local', api_key: '', base_url: 'http://10.0.0.5:11434' })),
    ).toEqual({});
    expect(validateAdd(form({ kind: 'anthropic', api_key: '' })).api_key).toMatch(/key/);
  });
  it('bounds the name and the key', () => {
    expect(validateAdd(form({ name: '   ' })).name).toBeDefined();
    expect(validateAdd(form({ name: 'x'.repeat(65) })).name).toMatch(/64/);
    expect(validateAdd(form({ name: 'x'.repeat(64) })).name).toBeUndefined();
    expect(validateAdd(form({ api_key: 'k'.repeat(1025) })).api_key).toBeDefined();
  });
  it('leaves a blank optional field out of the request, and trims', () => {
    expect(addBody(form({ name: '  OpenAI  ' }))).toEqual({
      kind: 'openai',
      name: 'OpenAI',
      api_key: 'sk-test',
    });
    expect(addBody(form({ kind: 'local', api_key: '', base_url: ' http://h:1 ' }))).toEqual({
      kind: 'local',
      name: 'OpenAI',
      base_url: 'http://h:1',
    });
  });
});

describe('showing numbers', () => {
  it('shortens token counts, and says unknown for null', () => {
    expect(formatTokens(null)).toBe('unknown');
    expect(formatTokens(512)).toBe('512');
    expect(formatTokens(8192)).toBe('8.2K');
    expect(formatTokens(128_000)).toBe('128K');
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(1_500_000)).toBe('1.5M');
  });
  it('says "cost unknown" rather than inventing a price', () => {
    expect(formatPrice(null, null)).toBe('cost unknown');
    expect(formatPrice('2.5', '10')).toBe('$2.5 in · $10 out per 1M');
    expect(formatPrice('2.5', null)).toBe('$2.5 in · ? out per 1M');
  });
  it('says when, in words, and a date once it is old', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    expect(formatWhen(null, now)).toBe('never');
    expect(formatWhen('nonsense', now)).toBe('unknown');
    expect(formatWhen(ago(10_000), now)).toBe('just now');
    expect(formatWhen(new Date(now.getTime() + 5000).toISOString(), now)).toBe('just now');
    expect(formatWhen(ago(60_000), now)).toBe('1 minute ago');
    expect(formatWhen(ago(5 * 60_000), now)).toBe('5 minutes ago');
    expect(formatWhen(ago(3 * 3_600_000), now)).toBe('3 hours ago');
    expect(formatWhen(ago(86_400_000), now)).toBe('1 day ago');
    expect(formatWhen(ago(70 * 86_400_000), now)).toBe('2026-09-28');
  });
  it('describes a refresh, including the reviewers it affects', () => {
    const base = {
      added: 0,
      changed: 0,
      deprecated: [],
      returned: 12,
      unchanged: 12,
      affected_reviewers: [],
      recovered: false,
    };
    expect(describeRefresh(base)).toBe('No change in 12 models.');
    expect(
      describeRefresh({
        ...base,
        added: 2,
        deprecated: ['a'],
        affected_reviewers: [{ slug: 'c', name: 'Correctness' }],
      }),
    ).toBe(
      '12 models: 2 new, 1 no longer offered. Reviewers using a model that left: Correctness.',
    );
  });
});
