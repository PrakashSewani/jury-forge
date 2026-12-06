import { describe, expect, it } from 'vitest';
import {
  type Adapter,
  ANTHROPIC_VERSION,
  apiRoot,
  authHeaders,
  defaultEndpoints,
  endpointUrl,
  isHeaderSafeKey,
  modelsUrl,
} from './adapter.ts';

const a = (
  wire: Adapter['wire'],
  baseUrl: string,
  kind: Adapter['kind'] = 'openai-compatible',
): Adapter => ({
  wire,
  baseUrl,
  kind,
});

describe('routes', () => {
  it.each([
    [
      a('openai_compatible', 'https://api.openai.com/v1', 'openai'),
      'https://api.openai.com/v1/models',
    ],
    [
      a('openai_compatible', 'https://api.commandcode.ai/provider/v1', 'commandcode'),
      'https://api.commandcode.ai/provider/v1/models',
    ],
    [
      a('openai_compatible', 'https://openrouter.ai/api/v1', 'openrouter'),
      'https://openrouter.ai/api/v1/models',
    ],
    [
      a('openai_compatible', 'https://gw.example.com/openai', 'openai-compatible'),
      'https://gw.example.com/openai/models',
    ],
    [
      a('anthropic_compatible', 'https://api.anthropic.com', 'anthropic'),
      'https://api.anthropic.com/v1/models',
    ],
    [
      a('anthropic_compatible', 'https://gw.example.com/anthropic/v1', 'anthropic'),
      'https://gw.example.com/anthropic/v1/models',
    ],
    [a('local', 'http://localhost:11434', 'local'), 'http://localhost:11434/v1/models'],
    [a('local', 'http://localhost:8000/v1', 'local'), 'http://localhost:8000/v1/models'],
  ])('models URL of %j', (adapter, url) => {
    expect(modelsUrl(adapter)).toBe(url);
  });

  it('adds the route of each endpoint to the root', () => {
    const adapter = a('openai_compatible', 'https://x.example/v1');
    expect(apiRoot(adapter)).toBe('https://x.example/v1');
    expect(endpointUrl(adapter, 'chat')).toBe('https://x.example/v1/chat/completions');
    expect(endpointUrl(adapter, 'responses')).toBe('https://x.example/v1/responses');
    expect(endpointUrl(adapter, 'messages')).toBe('https://x.example/v1/messages');
  });

  it('defaults a provider that states no route to its wire format', () => {
    expect(defaultEndpoints('anthropic_compatible')).toEqual(['messages']);
    expect(defaultEndpoints('openai_compatible')).toEqual(['chat']);
    expect(defaultEndpoints('local')).toEqual(['chat']);
  });
});

describe('headers', () => {
  it('sends a Bearer key to OpenAI-style APIs and x-api-key with the version to Anthropic-style', () => {
    expect(authHeaders(a('openai_compatible', 'https://x.example/v1'), 'k1')).toEqual({
      accept: 'application/json',
      authorization: 'Bearer k1',
    });
    expect(authHeaders(a('anthropic_compatible', 'https://x.example'), 'k1')).toEqual({
      accept: 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      'x-api-key': 'k1',
    });
  });

  it('sends no credential without a key', () => {
    expect(authHeaders(a('local', 'http://localhost:11434'), null)).toEqual({
      accept: 'application/json',
    });
  });

  it('accepts visible ASCII keys only', () => {
    expect(isHeaderSafeKey('sk-ant-api03_AbC-123.xyz~+/=')).toBe(true);
    for (const key of ['', ' ', 'a b', 'a\nb', 'a\r', 'a\0', 'é', 'k'.repeat(1025), '\t']) {
      expect(isHeaderSafeKey(key)).toBe(false);
    }
  });
});
