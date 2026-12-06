// `fetchCatalog` and `verifyKey` through the real egress module, against a scripted loopback
// server (a `local` rule: plain HTTP to its pinned address). Every request is recorded, so the
// tests can say what was sent, to which path, and in what order.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEgress } from '../egress/index.ts';
import type { Adapter } from './adapter.ts';
import { CATALOG_MAX_BYTES, fetchCatalog } from './catalog.ts';
import { ProviderError } from './errors.ts';
import { pickCheckModels, verifyKey } from './key-check.ts';
import { COMMANDCODE_MODELS, OPENROUTER_MODELS } from './models.fixture.ts';
import { parseModelPage } from './parse-models.ts';
import type { ListedModel } from './types.ts';

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
type Reply = { status: number; body?: unknown; raw?: string; headers?: Record<string, string> };
type Script = (request: Recorded) => Reply;

let server: Server;
let port: number;
let script: Script = () => ({ status: 200, body: {} });
let seen: Recorded[] = [];

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const recorded: Recorded = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(recorded);
      const reply = script(recorded);
      response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      response.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  script = () => ({ status: 200, body: {} });
});

const egress = () =>
  createEgress({
    rules: [{ kind: 'local', origin: `http://127.0.0.1:${port}`, addresses: ['127.0.0.1'] }],
  });
const openai = (kind: Adapter['kind'] = 'openai-compatible'): Adapter => ({
  wire: 'openai_compatible',
  kind,
  baseUrl: `http://127.0.0.1:${port}/v1`,
});
const anthropic = (): Adapter => ({
  wire: 'anthropic_compatible',
  kind: 'anthropic',
  baseUrl: `http://127.0.0.1:${port}`,
});
const list = (...ids: string[]) => ({ object: 'list', data: ids.map((id) => ({ id })) });
const KEY = 'sk-test-0123456789abcdef-SECRET';

async function errorOf(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error('expected a ProviderError');
}

describe('fetchCatalog', () => {
  it('lists the models with a Bearer key and nothing else', async () => {
    script = () => ({ status: 200, body: list('a', 'b') });
    const result = await fetchCatalog({ egress: egress(), adapter: openai(), key: KEY });
    expect(result.models.map((m) => m.modelId)).toEqual(['a', 'b']);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/v1/models' });
    expect(seen[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);
  });

  it('sends no credentials for a local server that takes no key', async () => {
    script = () => ({ status: 200, body: list('llama3.1:8b') });
    await fetchCatalog({
      egress: egress(),
      adapter: { ...openai('local'), wire: 'local' },
      key: null,
    });
    expect(seen[0]?.headers['authorization']).toBeUndefined();
    expect(seen[0]?.url).toBe('/v1/models');
  });

  it('follows Anthropic pages by cursor, sending its key and version headers', async () => {
    script = (request) =>
      request.url.includes('after_id=m2')
        ? {
            status: 200,
            body: { data: [{ id: 'm3', lifecycle: 'active' }], has_more: false, last_id: 'm3' },
          }
        : {
            status: 200,
            body: { data: [{ id: 'm1' }, { id: 'm2' }], has_more: true, last_id: 'm2' },
          };
    const result = await fetchCatalog({ egress: egress(), adapter: anthropic(), key: KEY });
    expect(result.models.map((m) => m.modelId)).toEqual(['m1', 'm2', 'm3']);
    expect(seen.map((r) => r.url)).toEqual([
      '/v1/models?limit=1000',
      '/v1/models?limit=1000&after_id=m2',
    ]);
    expect(seen[0]?.headers['x-api-key']).toBe(KEY);
    expect(seen[0]?.headers['anthropic-version']).toBe('2026-10-21');
    expect(seen[0]?.headers['authorization']).toBeUndefined();
  });

  it('refuses a provider that repeats a page', async () => {
    script = () => ({ status: 200, body: { data: [{ id: 'm1' }], has_more: true, last_id: 'm1' } });
    const error = await errorOf(fetchCatalog({ egress: egress(), adapter: anthropic(), key: KEY }));
    expect(error.code).toBe('provider_bad_response');
    expect(seen).toHaveLength(2);
  });

  it('stops after ten pages', async () => {
    let n = 0;
    script = () => {
      n += 1;
      return { status: 200, body: { data: [{ id: `m${n}` }], has_more: true, last_id: `m${n}` } };
    };
    const error = await errorOf(fetchCatalog({ egress: egress(), adapter: anthropic(), key: KEY }));
    expect(error.code).toBe('provider_bad_response');
    expect(seen).toHaveLength(10);
  });

  it.each([
    [401, 'provider_auth_failed'],
    [403, 'provider_auth_failed'],
    [404, 'provider_no_models_endpoint'],
    [405, 'provider_no_models_endpoint'],
    [429, 'provider_rate_limited'],
    [500, 'provider_server_error'],
    [503, 'provider_server_error'],
    [400, 'provider_bad_response'],
    [302, 'provider_bad_response'],
  ])('maps HTTP %i to %s', async (status, code) => {
    script = () => ({
      status,
      body: { error: { message: `leaked ${KEY}` } },
      headers: status === 302 ? { location: 'http://127.0.0.1:1/' } : {},
    });
    const error = await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key: KEY }));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    // No body, header, or key in what the error says.
    expect(`${error.message} ${error.detail ?? ''}`).not.toContain(KEY);
    expect(error.message).not.toContain('leaked');
  });

  it('rejects an answer that is not JSON, or has no models', async () => {
    script = () => ({ status: 200, raw: '<html>sign in</html>' });
    expect(
      (await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key: KEY }))).code,
    ).toBe('provider_bad_response');
    script = () => ({ status: 200, body: { data: [] } });
    expect(
      (await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key: KEY }))).code,
    ).toBe('provider_empty_catalog');
    script = () => ({ status: 200, body: { data: [{ id: 5 }] } });
    expect(
      (await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key: KEY }))).code,
    ).toBe('provider_empty_catalog');
  });

  it('takes a catalog larger than the 1 MiB egress default, up to its own cap', async () => {
    const big = list(
      ...Array.from({ length: 5000 }, (_, i) => `vendor/model-${i}-${'x'.repeat(230)}`),
    );
    const raw = JSON.stringify(big);
    expect(raw.length).toBeGreaterThan(1024 * 1024);
    script = () => ({ status: 200, raw });
    const result = await fetchCatalog({ egress: egress(), adapter: openai(), key: KEY });
    expect(result.models).toHaveLength(5000);
  });

  it('refuses an answer past its cap', async () => {
    script = () => ({
      status: 200,
      raw: `{"data":[${'{"id":"a"},'.repeat(Math.ceil(CATALOG_MAX_BYTES / 10) + 10)}{"id":"b"}]}`,
    });
    const error = await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key: KEY }));
    expect(error.code).toBe('provider_response_too_large');
  });

  it('reports a server that is not there', async () => {
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const gone = createEgress({
      rules: [{ kind: 'local', origin: `http://127.0.0.1:${deadPort}`, addresses: ['127.0.0.1'] }],
    });
    const error = await errorOf(
      fetchCatalog({
        egress: gone,
        adapter: { ...openai(), baseUrl: `http://127.0.0.1:${deadPort}/v1` },
        key: KEY,
      }),
    );
    expect(error.code).toBe('provider_unreachable');
    expect(error.detail).toBe('ECONNREFUSED');
  });

  it('reports a refusal by the egress rule without a key in it', async () => {
    const closed = createEgress({ rules: [] });
    const error = await errorOf(fetchCatalog({ egress: closed, adapter: openai(), key: KEY }));
    expect(error).toMatchObject({ code: 'provider_egress_refused', detail: 'not_allowlisted' });
    expect(error.message).not.toContain(KEY);
  });

  it('refuses a key a header cannot carry before any request', async () => {
    for (const key of ['a\r\nx-evil: 1', 'has space', '', 'k'.repeat(2000), 'ключ']) {
      const error = await errorOf(fetchCatalog({ egress: egress(), adapter: openai(), key }));
      expect(error.code).toBe('invalid_key_format');
    }
    expect(seen).toHaveLength(0);
  });
});

describe('verifyKey', () => {
  const models = (...ids: string[]): ListedModel[] =>
    ids.map((modelId) => ({
      modelId,
      displayName: null,
      contextWindow: null,
      maxOutput: null,
      supportedEndpoints: ['chat'],
      prices: null,
      capabilities: {},
      lifecycle: 'active',
    }));

  it('needs no key for a local server without one', async () => {
    const result = await verifyKey({
      egress: egress(),
      adapter: openai('local'),
      key: null,
      models: models('a'),
    });
    expect(result).toEqual({ method: 'none', model: null });
    expect(seen).toHaveLength(0);
  });

  it('trusts /models when it refuses a made-up key', async () => {
    script = (request) =>
      request.headers['authorization'] === `Bearer ${KEY}`
        ? { status: 200, body: list('a') }
        : { status: 401, body: { error: 'bad key' } };
    const result = await verifyKey({
      egress: egress(),
      adapter: openai(),
      key: KEY,
      models: models('a'),
    });
    expect(result).toEqual({ method: 'models', model: null });
    expect(seen).toHaveLength(1);
    const sentinel = String(seen[0]?.headers['authorization']);
    expect(sentinel).toMatch(/^Bearer jf-check-[0-9a-f]{24}$/);
    expect(sentinel).not.toContain(KEY);
  });

  it('makes one minimal completion when /models answers any key, and sends no repository content', async () => {
    script = (request) =>
      request.method === 'GET'
        ? { status: 200, body: list('a') }
        : { status: 200, body: { choices: [] } };
    const result = await verifyKey({
      egress: egress(),
      adapter: openai(),
      key: KEY,
      models: models('chat-1'),
    });
    expect(result).toEqual({ method: 'completion', model: 'chat-1' });
    const post = seen.find((r) => r.method === 'POST');
    expect(post?.url).toBe('/v1/chat/completions');
    expect(post?.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(post?.body ?? '')).toEqual({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      max_tokens: 256,
    });
  });

  it('rejects a bad key on a provider whose /models is public (CommandCode)', async () => {
    script = (request) =>
      request.method === 'GET'
        ? { status: 200, body: list('a') }
        : { status: 401, body: { error: { code: 'UNAUTHORIZED' } } };
    const error = await errorOf(
      verifyKey({
        egress: egress(),
        adapter: openai('commandcode'),
        key: KEY,
        models: models('a', 'b'),
      }),
    );
    expect(error.code).toBe('provider_auth_failed');
    // The key is about the key, not the model: no second model is tried.
    expect(seen.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it("tries OpenAI's spelling first and the other once on a 400", async () => {
    script = (request) => {
      if (request.method === 'GET') return { status: 200, body: list('a') };
      return request.body.includes('max_tokens')
        ? { status: 400, body: { error: 'Unsupported parameter: max_tokens' } }
        : { status: 200, body: {} };
    };
    const result = await verifyKey({
      egress: egress(),
      adapter: openai('openai'),
      key: KEY,
      models: models('gpt-x'),
    });
    expect(result.method).toBe('completion');
    const bodies = seen
      .filter((r) => r.method === 'POST')
      .map((r) => Object.keys(JSON.parse(r.body)));
    expect(bodies).toEqual([['model', 'messages', 'max_completion_tokens']]);

    seen = [];
    script = (request) => {
      if (request.method === 'GET') return { status: 200, body: list('a') };
      return request.body.includes('max_completion_tokens')
        ? { status: 422, body: {} }
        : { status: 200, body: {} };
    };
    await verifyKey({
      egress: egress(),
      adapter: openai('openai'),
      key: KEY,
      models: models('gpt-x'),
    });
    const spellings = seen
      .filter((r) => r.method === 'POST')
      .map((r) =>
        r.body.includes('max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens',
      );
    expect(spellings).toEqual(['max_completion_tokens', 'max_tokens']);
  });

  it('tries up to three models, then says the key could not be checked', async () => {
    script = (request) =>
      request.method === 'GET' ? { status: 200, body: list('a') } : { status: 404, body: {} };
    const error = await errorOf(
      verifyKey({
        egress: egress(),
        adapter: openai(),
        key: KEY,
        models: models('m1', 'm2', 'm3', 'm4'),
      }),
    );
    expect(error.code).toBe('provider_check_failed');
    const tried = seen.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body).model);
    expect(tried).toEqual(['m1', 'm2', 'm3']);
  });

  it('stops at a rate limit', async () => {
    script = (request) =>
      request.method === 'GET' ? { status: 200, body: list('a') } : { status: 429, body: {} };
    const error = await errorOf(
      verifyKey({ egress: egress(), adapter: openai(), key: KEY, models: models('m1', 'm2') }),
    );
    expect(error.code).toBe('provider_rate_limited');
    expect(seen.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('treats a /models route that errors as "cannot tell" and lets the completion decide', async () => {
    let gets = 0;
    script = (request) => {
      if (request.method === 'POST') return { status: 200, body: {} };
      gets += 1;
      return { status: 500, body: {} };
    };
    const result = await verifyKey({
      egress: egress(),
      adapter: openai(),
      key: KEY,
      models: models('m1'),
    });
    expect(result.method).toBe('completion');
    expect(gets).toBe(1);
  });

  it('uses the Messages route for an Anthropic-compatible API', async () => {
    script = (request) =>
      request.method === 'GET'
        ? { status: 200, body: list('claude-x') }
        : { status: 200, body: {} };
    const result = await verifyKey({
      egress: egress(),
      adapter: anthropic(),
      key: KEY,
      models: [{ ...models('claude-x')[0], supportedEndpoints: ['messages'] } as ListedModel],
    });
    expect(result.method).toBe('completion');
    const post = seen.find((r) => r.method === 'POST');
    expect(post?.url).toBe('/v1/messages');
    expect(post?.headers['x-api-key']).toBe(KEY);
    expect(JSON.parse(post?.body ?? '')).toEqual({
      model: 'claude-x',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
    });
  });

  it('uses the Responses route for a model that offers only that', async () => {
    script = (request) =>
      request.method === 'GET' ? { status: 200, body: list('r') } : { status: 200, body: {} };
    await verifyKey({
      egress: egress(),
      adapter: openai(),
      key: KEY,
      models: [{ ...models('r')[0], supportedEndpoints: ['responses'] } as ListedModel],
    });
    const post = seen.find((r) => r.method === 'POST');
    expect(post?.url).toBe('/v1/responses');
    expect(JSON.parse(post?.body ?? '')).toMatchObject({ model: 'r', max_output_tokens: 256 });
  });

  it('puts the key in no error, whatever the provider echoes', async () => {
    script = (request) =>
      request.method === 'GET'
        ? { status: 200, body: list('a') }
        : { status: 500, body: { echo: KEY } };
    const error = await errorOf(
      verifyKey({ egress: egress(), adapter: openai(), key: KEY, models: models('m1') }),
    );
    expect(JSON.stringify({ m: error.message, d: error.detail, c: error.code })).not.toContain(KEY);
  });
});

describe('pickCheckModels', () => {
  const m = (
    modelId: string,
    input: string | null,
    options: { chat?: boolean; endpoints?: ListedModel['supportedEndpoints'] } = {},
  ): ListedModel => ({
    modelId,
    displayName: null,
    contextWindow: null,
    maxOutput: null,
    supportedEndpoints: options.endpoints ?? ['chat'],
    prices: input === null ? null : { input, output: null, cacheRead: null, cacheWrite: null },
    capabilities: options.chat === undefined ? {} : { chat: options.chat },
    lifecycle: 'active',
  });
  const ids = (models: ListedModel[]) => pickCheckModels(models).map((x) => x.modelId);

  it('takes the cheapest priced models first, then by id', () => {
    expect(ids([m('c', null), m('b', '3'), m('a', '1'), m('d', '2'), m('e', '0.5')])).toEqual([
      'e',
      'a',
      'd',
    ]);
  });

  it('puts an unknown price before a free model, whose tier is rate limited', () => {
    expect(ids([m('free:free', '0'), m('unknown', null), m('paid', '2')])).toEqual([
      'paid',
      'unknown',
      'free:free',
    ]);
  });

  it('prefers a chat route to a Messages-only model whatever the ids or prices say', () => {
    const claude = m('claude-haiku', '0.1', { endpoints: ['messages'] });
    const responses = m('resp', '0.1', { endpoints: ['responses'] });
    const chat = m('zzz-chat', '50', { endpoints: ['chat', 'messages'] });
    expect(ids([claude, responses, chat])).toEqual(['zzz-chat', 'resp', 'claude-haiku']);
  });

  it('leaves out models that are not for chat, unless nothing else is left', () => {
    expect(
      ids([
        m('text-embedding-3', null),
        m('whisper-1', null),
        m('gpt-x', null),
        m('img', null, { chat: false }),
      ]),
    ).toEqual(['gpt-x']);
    expect(ids([m('text-embedding-3', null), m('whisper-1', null)])).toEqual([
      'text-embedding-3',
      'whisper-1',
    ]);
    expect(ids([m('a', null, { chat: false })])).toEqual(['a']);
  });

  it("tries CommandCode's chat models before its Messages-only Claude model", () => {
    const page = parseModelPage('openai_compatible', 'commandcode', { data: COMMANDCODE_MODELS });
    expect(page.models.find((x) => x.modelId === 'claude-sonnet-5-5')?.supportedEndpoints).toEqual([
      'messages',
    ]);
    const picked = pickCheckModels(page.models);
    expect(picked).toHaveLength(3);
    expect(picked.slice(0, 2).every((x) => x.supportedEndpoints.includes('chat'))).toBe(true);
    expect(picked[2]?.modelId).toBe('claude-sonnet-5-5');
  });

  it("does not start with OpenRouter's free models when a paid one is listed", () => {
    const page = parseModelPage('openai_compatible', 'openrouter', {
      data: [
        ...OPENROUTER_MODELS,
        {
          id: 'vendor/some-model:free',
          architecture: { output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
        },
      ],
    });
    const picked = pickCheckModels(page.models).map((x) => x.modelId);
    expect(picked).not.toContain('vendor/some-model:free');
    expect(picked[0]).toBe('qwen/qwen4-35b-a3b');
  });
});
