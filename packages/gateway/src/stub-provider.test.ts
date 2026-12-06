// The stub provider (testkit; WP 1-21) through the real gateway: the same SDK, egress module, probe,
// and catalog code a review uses, with no key and no network. If these pass, the pipeline runs offline.
import {
  generateValue,
  type StubProvider,
  type StubRequest,
  startStubProvider,
} from '@jury-forge/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createGateway, ModelCallError } from './complete/index.ts';
import { createEgress } from './egress/index.ts';
import { runProbe } from './probe/runner.ts';
import { ProbeOutputSchema } from './probe/schema.ts';
import type { Adapter } from './providers/adapter.ts';
import { fetchCatalog } from './providers/catalog.ts';
import { verifyKey } from './providers/key-check.ts';

const Review = z.strictObject({
  verdict: z.enum(['ok', 'concerns']),
  items: z
    .array(
      z.strictObject({
        file: z.string(),
        line: z.number().int().min(1),
        note: z.string().nullable(),
      }),
    )
    .max(5),
  summary: z.string().min(3),
  confidence: z.number().min(0).max(1),
  flags: z.object({ blocking: z.boolean(), tags: z.array(z.string()).optional() }),
});

let stub: StubProvider;
beforeAll(async () => {
  stub = await startStubProvider();
});
afterAll(async () => {
  await stub.stop();
});
beforeEach(() => stub.clear());

const egress = () =>
  createEgress({ rules: [{ kind: 'local', origin: stub.url, addresses: ['127.0.0.1'] }] });
const chat: Adapter = { wire: 'openai_compatible', kind: 'openai-compatible', baseUrl: '' };
const adapters = {
  chat: (): Adapter => ({ ...chat, baseUrl: `${stub.url}/v1` }),
  messages: (): Adapter => ({ wire: 'anthropic_compatible', kind: 'anthropic', baseUrl: stub.url }),
};

function gateway(endpoint: 'chat' | 'messages', mode: 'tool' | 'schema' | 'prompt') {
  return createGateway({
    resolve: async () => ({
      providerId: 'stub',
      adapter: adapters[endpoint](),
      endpoint,
      modelId: 'stub-chat',
      key: null,
      mode,
      contextWindow: 100_000,
      egress: egress(),
    }),
  });
}
const ask = (over: Record<string, unknown> = {}) => ({
  providerModelId: 'x',
  system: 'You review code.',
  messages: [{ role: 'user' as const, content: 'Review this.' }],
  schema: Review,
  schemaName: 'review',
  ...over,
});

describe('the generator', () => {
  it('satisfies the schemas a review will ask for', () => {
    for (const schema of [
      Review,
      ProbeOutputSchema,
      z.strictObject({
        a: z.enum(['x', 'y']),
        b: z.array(z.number()).min(2),
        c: z.union([z.string(), z.null()]),
        d: z.literal('k'),
      }),
    ]) {
      const value = generateValue(z.toJSONSchema(schema));
      expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
  });

  it('is the same every time, and handles the corners', () => {
    const schema = z.toJSONSchema(Review);
    expect(generateValue(schema)).toEqual(generateValue(schema));
    expect(generateValue({ type: 'integer', minimum: 5 })).toBe(5);
    expect(generateValue({ type: 'integer', maximum: 0 })).toBe(0);
    expect(generateValue({ type: ['null', 'string'] })).toBe('stub');
    expect(generateValue({ anyOf: [{ type: 'null' }, { type: 'boolean' }] })).toBe(false);
    expect(generateValue({ type: 'string', minLength: 8 })).toBe('stubxxxx');
    expect(generateValue(undefined)).toBeNull();
    // A schema that nests forever stops.
    const loop: Record<string, unknown> = { type: 'object', required: ['a'], properties: {} };
    (loop['properties'] as Record<string, unknown>)['a'] = loop;
    expect(() => generateValue(loop)).not.toThrow();
  });
});

describe.each(['chat', 'messages'] as const)('answering through the gateway on %s', (endpoint) => {
  it.each(['tool', 'schema', 'prompt'] as const)(
    'returns a valid value in the %s mode, for any schema',
    async (mode) => {
      for (const schema of [Review, ProbeOutputSchema]) {
        const result = await gateway(endpoint, mode).complete(ask({ schema }));
        expect(schema.safeParse(result.output).success).toBe(true);
        expect(result).toMatchObject({ mode, endpoint, repaired: false });
        expect(stub.requests.at(-1)).toMatchObject({ route: endpoint, mode });
      }
    },
  );
});

describe('scripting', () => {
  it('answers a chosen value, from a string match, a predicate, or a function of the request', async () => {
    stub.script({
      when: 'SPECIAL',
      replies: {
        kind: 'ok',
        value: {
          verdict: 'ok',
          items: [],
          summary: 'matched',
          confidence: 1,
          flags: { blocking: false },
        },
      },
    });
    const matched = await gateway('chat', 'tool').complete(
      ask({ messages: [{ role: 'user', content: 'a SPECIAL diff' }] }),
    );
    expect(matched.output.summary).toBe('matched');
    const plain = await gateway('chat', 'tool').complete(ask());
    expect(plain.output.summary).not.toBe('matched');

    stub.script({
      when: (r) => r.mode === 'schema',
      replies: {
        kind: 'ok',
        value: (r: StubRequest) => ({
          verdict: 'ok',
          items: [],
          summary: `saw ${r.route}`,
          confidence: 0,
          flags: { blocking: false },
        }),
      },
    });
    expect((await gateway('messages', 'schema').complete(ask())).output.summary).toBe(
      'saw messages',
    );
  });

  it('plays a sequence once each and repeats the last: a rate limit, then success', async () => {
    stub.script({
      replies: [{ kind: 'status', status: 429, headers: { 'retry-after': '5' } }, { kind: 'ok' }],
    });
    const first = await gateway('chat', 'tool')
      .complete(ask())
      .catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ModelCallError);
    expect(first).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 5, kind: 'transient' });
    expect((await gateway('chat', 'tool').complete(ask())).output.verdict).toBe('ok');
    expect((await gateway('chat', 'tool').complete(ask())).output.verdict).toBe('ok');
  });

  it.each([
    [{ kind: 'length' as const }, 'finish_length'],
    [{ kind: 'prose' as const }, 'no_output'],
    [{ kind: 'invalid' as const }, 'invalid_output'],
    [{ kind: 'status' as const, status: 401 }, 'auth_failed'],
    [{ kind: 'status' as const, status: 503 }, 'provider_unavailable'],
  ])('plays %j as %s', async (reply, code) => {
    stub.script({ replies: reply });
    for (const endpoint of ['chat', 'messages'] as const) {
      const error = await gateway(endpoint, 'tool')
        .complete(ask())
        .catch((e: unknown) => e);
      expect(error, `${endpoint} ${reply.kind}`).toMatchObject({ code });
    }
  });

  it('plays a delay and silence', async () => {
    stub.script({ replies: { kind: 'delay', ms: 80, reply: { kind: 'ok' } } });
    const started = Date.now();
    await gateway('chat', 'tool').complete(ask());
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    stub.clear();
    stub.script({ replies: { kind: 'hang' } });
    expect(
      await gateway('chat', 'tool')
        .complete(ask({ timeoutMs: 200 }))
        .catch((e: unknown) => e),
    ).toMatchObject({ code: 'timeout' });
  });

  it('answers a request that asks for no structure with a plain word', async () => {
    const result = await fetch(`${stub.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'stub-chat',
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      }),
    });
    const body = (await result.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe('OK');
  });

  it('logs every request and forgets them on clear', async () => {
    await gateway('chat', 'tool').complete(ask());
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({ method: 'POST', route: 'chat', mode: 'tool' });
    stub.clear();
    expect(stub.requests).toHaveLength(0);
  });
});

describe('the rest of the offline stack', () => {
  it.each(['chat', 'messages'] as const)(
    'passes a whole capability probe on %s, in every mode',
    async (endpoint) => {
      const report = await runProbe({
        egress: egress(),
        target: { adapter: adapters[endpoint](), endpoint, modelId: 'stub-chat', key: null },
      });
      expect(report).toMatchObject({ status: 'passed', authOk: true });
      expect(report.modes.map((m) => m.status)).toEqual(['passed', 'passed', 'passed']);
    },
  );

  it.each(['chat', 'messages'] as const)(
    'lists its models and accepts a key check on %s',
    async (endpoint) => {
      const adapter = adapters[endpoint]();
      const catalog = await fetchCatalog({ egress: egress(), adapter, key: null });
      expect(catalog.models.map((m) => m.modelId)).toEqual(['stub-chat', 'stub-reasoner']);
      expect(
        await verifyKey({ egress: egress(), adapter, key: null, models: catalog.models }),
      ).toEqual({ method: 'none', model: null });
    },
  );

  it('refuses a wrong key when it is given one to hold', async () => {
    const locked = await startStubProvider({ key: 'stub-secret-key-0123456789' });
    try {
      const rule = { kind: 'local' as const, origin: locked.url, addresses: ['127.0.0.1'] };
      const adapter: Adapter = { ...chat, baseUrl: `${locked.url}/v1` };
      await expect(
        fetchCatalog({
          egress: createEgress({ rules: [rule] }),
          adapter,
          key: 'wrong-key-0123456789',
        }),
      ).rejects.toMatchObject({ code: 'provider_auth_failed' });
      const ok = await fetchCatalog({
        egress: createEgress({ rules: [rule] }),
        adapter,
        key: 'stub-secret-key-0123456789',
      });
      expect(ok.models).toHaveLength(2);
    } finally {
      await locked.stop();
    }
  });
});
