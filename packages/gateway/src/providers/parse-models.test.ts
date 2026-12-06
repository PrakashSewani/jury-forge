import { describe, expect, it } from 'vitest';
import { ProviderError } from './errors.ts';
import { COMMANDCODE_MODELS, OPENROUTER_MODELS } from './models.fixture.ts';
import { dedupeModels, MAX_MODELS, parseModelPage } from './parse-models.ts';

const badShape = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe('provider_bad_response');
    return;
  }
  throw new Error('expected provider_bad_response');
};

describe('OpenRouter', () => {
  const page = parseModelPage('openai_compatible', 'openrouter', { data: OPENROUTER_MODELS });

  it('reads context, output limit, endpoints, capabilities, and exact prices per 1M tokens', () => {
    const qwen = page.models.find((m) => m.modelId === 'qwen/qwen4-35b-a3b');
    expect(qwen).toMatchObject({
      displayName: 'Qwen: Qwen4 35B A3B',
      contextWindow: 1048576,
      maxOutput: 65536,
      supportedEndpoints: ['chat', 'responses', 'messages'],
      prices: { input: '0.06', output: '0.36', cacheRead: '0.003', cacheWrite: null },
      capabilities: {
        chat: true,
        vision: true,
        tools: true,
        structured_output: true,
        reasoning: true,
      },
      lifecycle: 'active',
    });
  });

  it('reads a variable price ("-1") as unknown', () => {
    const auto = page.models.find((m) => m.modelId === 'openrouter/auto');
    expect(auto?.prices).toBeNull();
  });

  it('marks a model with no text output as not a chat model', () => {
    const image = parseModelPage('openai_compatible', 'openrouter', {
      data: [
        {
          id: 'vendor/image-maker',
          architecture: { input_modalities: ['text'], output_modalities: ['image'] },
          pricing: { prompt: '0.000001', completion: '0.000002' },
        },
      ],
    });
    expect(image.models[0]?.capabilities).toMatchObject({ chat: false, vision: false });
  });

  it('uses the base price of a model with tiered long-context prices', () => {
    const tiered = OPENROUTER_MODELS.find((m) => 'overrides' in m.pricing);
    expect(tiered).toBeDefined();
    const model = page.models.find((m) => m.modelId === tiered?.id);
    expect(model?.prices).toEqual({ input: '8', output: '40', cacheRead: '0.4', cacheWrite: '10' });
  });

  it('keeps a missing output limit null instead of guessing', () => {
    const noMax = OPENROUTER_MODELS.find((m) => m.top_provider.max_completion_tokens == null);
    expect(noMax).toBeDefined();
    expect(page.models.find((m) => m.modelId === noMax?.id)?.maxOutput).toBeNull();
  });

  it('counts nothing as skipped for the recorded models', () => {
    expect(page.skipped).toBe(0);
    expect(page.models).toHaveLength(OPENROUTER_MODELS.length);
  });
});

describe('CommandCode', () => {
  const page = parseModelPage('openai_compatible', 'commandcode', {
    object: 'list',
    data: COMMANDCODE_MODELS,
  });

  it('routes a Claude model to messages only, as its supported_endpoints say', () => {
    expect(page.models.find((m) => m.modelId === 'claude-sonnet-5-5')).toMatchObject({
      displayName: 'Claude Sonnet 5.5',
      contextWindow: 1000000,
      supportedEndpoints: ['messages'],
      prices: null,
    });
  });

  it('orders a model on several routes chat, responses, messages', () => {
    const model = page.models.find((m) => m.supportedEndpoints.length === 3);
    expect(model?.supportedEndpoints).toEqual(['chat', 'responses', 'messages']);
  });

  it('keeps vendor-prefixed ids exactly', () => {
    expect(page.models.map((m) => m.modelId)).toContain('deepseek/deepseek-v4-flash');
  });
});

describe('Anthropic', () => {
  const body = {
    data: [
      {
        type: 'model',
        id: 'claude-opus-5-5',
        display_name: 'Claude Opus 5.5',
        lifecycle: 'active',
        max_input_tokens: 1000000,
        max_tokens: 128000,
        capabilities: {
          structured_outputs: { supported: true },
          image_input: { supported: true },
          thinking: { supported: true, types: {} },
        },
      },
      {
        type: 'model',
        id: 'claude-old-1',
        display_name: 'Old',
        lifecycle: 'deprecated',
        max_input_tokens: null,
        max_tokens: null,
        capabilities: null,
      },
      { type: 'model', id: 'claude-gone-1', display_name: 'Gone', lifecycle: 'retired' },
      { type: 'model' },
    ],
    first_id: 'claude-opus-5-5',
    last_id: 'claude-gone-1',
    has_more: true,
  };
  const page = parseModelPage('anthropic_compatible', 'anthropic', body);

  it('reads limits and capability claims and routes to messages', () => {
    expect(page.models[0]).toMatchObject({
      modelId: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      contextWindow: 1000000,
      maxOutput: 128000,
      supportedEndpoints: ['messages'],
      capabilities: { chat: true, structured_output: true, vision: true, reasoning: true },
      lifecycle: 'active',
    });
  });

  it('keeps a deprecated model, flagged, and drops a retired one', () => {
    expect(page.models.map((m) => [m.modelId, m.lifecycle])).toEqual([
      ['claude-opus-5-5', 'active'],
      ['claude-old-1', 'deprecated'],
    ]);
    expect(page.models[1]).toMatchObject({ contextWindow: null, maxOutput: null });
  });

  it('counts the item with no id as skipped and offers the next cursor', () => {
    expect(page.skipped).toBe(1);
    expect(page.nextAfterId).toBe('claude-gone-1');
  });

  it('has no next cursor on the last page', () => {
    const last = parseModelPage('anthropic_compatible', 'anthropic', {
      data: [{ id: 'm' }],
      has_more: false,
      last_id: 'm',
    });
    expect(last.nextAfterId).toBeNull();
  });
});

describe('OpenAI-style lists (OpenAI, gateways, local servers)', () => {
  it('reads ids and defaults the route to chat', () => {
    const page = parseModelPage('openai_compatible', 'openai', {
      object: 'list',
      data: [
        { id: 'gpt-x', object: 'model', created: 1, owned_by: 'openai' },
        { id: 'text-embedding-y' },
      ],
    });
    expect(page.models.map((m) => [m.modelId, m.supportedEndpoints, m.contextWindow])).toEqual([
      ['gpt-x', ['chat'], null],
      ['text-embedding-y', ['chat'], null],
    ]);
  });

  it("reads Ollama's list under the local wire kind", () => {
    const page = parseModelPage('local', 'local', {
      object: 'list',
      data: [{ id: 'llama3.1:8b', object: 'model', owned_by: 'library' }],
    });
    expect(page.models).toHaveLength(1);
    expect(page.models[0]?.supportedEndpoints).toEqual(['chat']);
  });
});

describe('untrusted input', () => {
  it.each([null, 'text', 7, [], {}, { data: 'x' }, { data: {} }, { models: [] }])(
    'refuses %j as a list',
    (body) => {
      badShape(() => parseModelPage('openai_compatible', 'openai', body));
    },
  );

  it('skips items that are not usable models and says how many', () => {
    const page = parseModelPage('openai_compatible', 'openai', {
      data: [
        { id: 'ok' },
        { id: '' },
        { id: 7 },
        { id: 'has\nnewline' },
        { id: 'x'.repeat(257) },
        null,
        'string',
        [],
        { name: 'no id' },
      ],
    });
    expect(page.models.map((m) => m.modelId)).toEqual(['ok']);
    expect(page.skipped).toBe(8);
  });

  it('does not take a limit that is not a positive integer', () => {
    const page = parseModelPage('openai_compatible', 'commandcode', {
      data: [
        { id: 'a', context_length: -1 },
        { id: 'b', context_length: 1.5 },
        { id: 'c', context_length: '1000' },
        { id: 'd', context_length: 2 ** 40 },
      ],
    });
    expect(page.models.map((m) => m.contextWindow)).toEqual([null, null, null, null]);
  });

  it('refuses a list larger than any real catalog', () => {
    badShape(() =>
      parseModelPage('openai_compatible', 'openai', {
        data: Array.from({ length: MAX_MODELS + 1 }, (_, i) => ({ id: `m${i}` })),
      }),
    );
  });

  it('ignores a price that is not plain decimal text', () => {
    const page = parseModelPage('openai_compatible', 'openrouter', {
      data: [{ id: 'm', pricing: { prompt: 1e-7, completion: '1e-7', input_cache_read: '-3' } }],
    });
    expect(page.models[0]?.prices).toBeNull();
  });
});

describe('dedupeModels', () => {
  it('keeps the first of a repeated id', () => {
    const a = parseModelPage('openai_compatible', 'openai', {
      data: [{ id: 'm' }, { id: 'n' }, { id: 'm' }],
    }).models;
    expect(dedupeModels(a).map((m) => m.modelId)).toEqual(['m', 'n']);
  });
});
