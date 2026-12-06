import { describe, expect, it } from 'vitest';
import { COMMANDCODE_MODELS } from './models.fixture.ts';
import { parseModelPage } from './parse-models.ts';
import { enrichModels, parseRegistry } from './registry.ts';
import { REGISTRY_SNAPSHOT } from './registry-snapshot.ts';
import type { ListedModel } from './types.ts';

const listed = (modelId: string, fields: Partial<ListedModel> = {}): ListedModel => ({
  modelId,
  displayName: null,
  contextWindow: null,
  maxOutput: null,
  supportedEndpoints: ['chat'],
  prices: null,
  capabilities: {},
  lifecycle: 'active',
  ...fields,
});

const entry = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  source: 'https://example.com/models',
  verifiedAt: '2026-12-06',
  ...more,
});

describe('the bundled snapshot', () => {
  it('is valid, versioned, and every entry names its source and date', () => {
    expect(REGISTRY_SNAPSHOT.version).toBeGreaterThanOrEqual(1);
    expect(REGISTRY_SNAPSHOT.entries.length).toBeGreaterThan(0);
    for (const e of REGISTRY_SNAPSHOT.entries) {
      expect(e.source).toMatch(/^https:\/\//);
      expect(e.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('carries no price: a price comes from a provider or an admin (spec §6)', () => {
    for (const e of REGISTRY_SNAPSHOT.entries) expect(e.prices).toBeUndefined();
  });
});

describe('parseRegistry', () => {
  it('accepts a minimal registry', () => {
    expect(parseRegistry({ version: 1, entries: [entry('m')] }).entries).toHaveLength(1);
  });

  it.each([
    ['a duplicate id', { version: 1, entries: [entry('m'), entry('m')] }],
    ['an unknown key', { version: 1, entries: [entry('m', { pricing: {} })] }],
    ['an unknown top-level key', { version: 1, entries: [], url: 'https://x.example' }],
    ['no source', { version: 1, entries: [{ id: 'm', verifiedAt: '2026-12-06' }] }],
    ['a source that is not a URL', { version: 1, entries: [entry('m', { source: 'memory' })] }],
    [
      'a date that is not a date',
      { version: 1, entries: [entry('m', { verifiedAt: '2026-13-40' })] },
    ],
    ['a zero context window', { version: 1, entries: [entry('m', { contextWindow: 0 })] }],
    ['a fractional limit', { version: 1, entries: [entry('m', { maxOutput: 1.5 })] }],
    ['version 0', { version: 0, entries: [] }],
    [
      'a price that is not decimal text',
      {
        version: 1,
        entries: [
          entry('m', { prices: { input: 1, output: null, cacheRead: null, cacheWrite: null } }),
        ],
      },
    ],
  ])('refuses %s', (_name, value) => {
    expect(() => parseRegistry(value)).toThrow();
  });
});

describe('enrichModels', () => {
  const registry = parseRegistry({
    version: 7,
    entries: [
      entry('claude-x', {
        displayName: 'Claude X',
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        capabilities: { chat: true, vision: true, structured_output: false },
      }),
      entry('priced', { prices: { input: '2', output: '10', cacheRead: null, cacheWrite: null } }),
    ],
  });

  it('fills what the provider left out and says it did', () => {
    const [model] = enrichModels([listed('claude-x', { contextWindow: 200_000 })], registry);
    expect(model).toMatchObject({
      displayName: 'Claude X',
      contextWindow: 200_000,
      maxOutput: 128_000,
      capabilities: { chat: true, vision: true, structured_output: false },
      enrichedFrom: { registryVersion: 7, entry: 'claude-x' },
      pricingSource: null,
    });
  });

  it('lets the provider win every field it states', () => {
    const [model] = enrichModels(
      [
        listed('claude-x', {
          displayName: 'Their Name',
          contextWindow: 5,
          maxOutput: 6,
          capabilities: { vision: false },
        }),
      ],
      registry,
    );
    expect(model).toMatchObject({
      displayName: 'Their Name',
      contextWindow: 5,
      maxOutput: 6,
      capabilities: { chat: true, vision: false },
    });
  });

  it('leaves an unknown model alone, with unknown limits and no price', () => {
    const input = listed('mystery');
    const [model] = enrichModels([input], registry);
    expect(model).toEqual({ ...input, pricingSource: null, enrichedFrom: null });
  });

  it('keeps a provider price as source "provider" and takes a registry price only when there is none', () => {
    const provider = { input: '1', output: '2', cacheRead: null, cacheWrite: null };
    const [own] = enrichModels([listed('priced', { prices: provider })], registry);
    expect(own).toMatchObject({ prices: provider, pricingSource: 'provider', enrichedFrom: null });
    const [fromRegistry] = enrichModels([listed('priced')], registry);
    expect(fromRegistry).toMatchObject({
      prices: { input: '2', output: '10' },
      pricingSource: 'registry',
      enrichedFrom: { registryVersion: 7, entry: 'priced' },
    });
  });

  it('never adds a model the provider did not list', () => {
    expect(enrichModels([], registry)).toEqual([]);
    expect(enrichModels([listed('other')], registry).map((m) => m.modelId)).toEqual(['other']);
  });

  it('matches the id exactly', () => {
    const [model] = enrichModels([listed('Claude-X')], registry);
    expect(model?.enrichedFrom).toBeNull();
  });

  it("enriches CommandCode's Claude model from the bundled snapshot, as the live list gave it", () => {
    const page = parseModelPage('openai_compatible', 'commandcode', { data: COMMANDCODE_MODELS });
    const catalog = enrichModels(page.models, REGISTRY_SNAPSHOT);
    const sonnet = catalog.find((m) => m.modelId === 'claude-sonnet-5-5');
    expect(sonnet).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 128000,
      supportedEndpoints: ['messages'],
      pricingSource: null,
      prices: null,
      capabilities: { chat: true, tools: true, vision: true, reasoning: true },
    });
    expect(sonnet?.enrichedFrom).toEqual({
      registryVersion: REGISTRY_SNAPSHOT.version,
      entry: 'claude-sonnet-5-5',
    });
    const other = catalog.find((m) => m.modelId === 'deepseek/deepseek-v4-flash');
    expect(other).toMatchObject({ maxOutput: null, enrichedFrom: null });
  });
});
