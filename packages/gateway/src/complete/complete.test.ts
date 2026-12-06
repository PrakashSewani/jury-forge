// `complete()` through the real AI SDK and egress module, against a server that replays provider
// answers (provider-replies.fixture.ts). The contract suite runs for every provider kind and every
// mode; the rest are the failure classes, the caps, the limiter, and the record of what was sent.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decideFailure, type ProbeMode } from '@jury-forge/domain';
import { chat, messages, type Reply } from '@jury-forge/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createEgress, type Egress } from '../egress/index.ts';
import type { Adapter } from '../providers/adapter.ts';
import type { Endpoint } from '../providers/types.ts';
import { redactSecrets } from '../redaction/index.ts';
import { createGateway, type GatewayOptions, type ResolvedModel } from './complete.ts';
import { ModelCallError } from './errors.ts';
import { ProviderLimiter } from './limiter.ts';

const KEY = 'sk-gw-0123456789abcdef-SECRET';
const Review = z.strictObject({
  verdict: z.enum(['ok', 'concerns']),
  items: z.array(z.strictObject({ file: z.string(), line: z.number().int() })).max(5),
  summary: z.string(),
});
const VALID = { verdict: 'concerns', items: [{ file: 'src/a.ts', line: 3 }], summary: 'one thing' };

interface Seen {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}
let server: Server;
let port: number;
let seen: Seen[] = [];
const answer = (_n: number, request: Seen): Reply =>
  request.body['tools'] === undefined ? chat.content(JSON.stringify(VALID)) : chat.tool(VALID);
let script: (n: number, request: Seen) => Reply | 'hang' = answer;
let delayMs = 0;
let inFlight = 0;
let peak = 0;

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', async () => {
      const recorded: Seen = {
        path: request.url ?? '',
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      seen.push(recorded);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        const reply = script(seen.length, recorded);
        if (reply === 'hang') return;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        response.writeHead(reply.status, {
          'content-type': 'application/json',
          ...(reply.headers ?? {}),
        });
        response.end(JSON.stringify(reply.body));
      } finally {
        inFlight -= 1;
      }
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
  script = answer;
  delayMs = 0;
  inFlight = 0;
  peak = 0;
  closes.count = 0;
});

interface Kind {
  name: string;
  endpoint: Endpoint;
  adapter: (base: string) => Adapter;
  /** The path the SDK calls under this kind's base URL. */
  path: string;
  auth: 'bearer' | 'x-api-key';
  replies: typeof chat | typeof messages;
}
const KINDS: Kind[] = [
  {
    name: 'openai',
    endpoint: 'chat',
    adapter: (o) => ({ wire: 'openai_compatible', kind: 'openai', baseUrl: `${o}/v1` }),
    path: '/v1/chat/completions',
    auth: 'bearer',
    replies: chat,
  },
  {
    name: 'openrouter',
    endpoint: 'chat',
    adapter: (o) => ({ wire: 'openai_compatible', kind: 'openrouter', baseUrl: `${o}/api/v1` }),
    path: '/api/v1/chat/completions',
    auth: 'bearer',
    replies: chat,
  },
  {
    name: 'commandcode on chat',
    endpoint: 'chat',
    adapter: (o) => ({
      wire: 'openai_compatible',
      kind: 'commandcode',
      baseUrl: `${o}/provider/v1`,
    }),
    path: '/provider/v1/chat/completions',
    auth: 'bearer',
    replies: chat,
  },
  {
    name: 'commandcode on messages',
    endpoint: 'messages',
    adapter: (o) => ({
      wire: 'openai_compatible',
      kind: 'commandcode',
      baseUrl: `${o}/provider/v1`,
    }),
    path: '/provider/v1/messages',
    auth: 'x-api-key',
    replies: messages,
  },
  {
    name: 'anthropic',
    endpoint: 'messages',
    adapter: (o) => ({ wire: 'anthropic_compatible', kind: 'anthropic', baseUrl: o }),
    path: '/v1/messages',
    auth: 'x-api-key',
    replies: messages,
  },
  {
    name: 'local',
    endpoint: 'chat',
    adapter: (o) => ({ wire: 'local', kind: 'local', baseUrl: o }),
    path: '/v1/chat/completions',
    auth: 'bearer',
    replies: chat,
  },
];
const MODES: ProbeMode[] = ['tool', 'schema', 'prompt'];

const origin = () => `http://127.0.0.1:${port}`;
const closes = { count: 0 };
const newEgress = (): Egress => {
  const inner = createEgress({
    rules: [{ kind: 'local', origin: origin(), addresses: ['127.0.0.1'] }],
  });
  return {
    ...inner,
    close: async () => {
      closes.count += 1;
      await inner.close();
    },
  };
};

function gatewayFor(
  kind: Kind,
  mode: ProbeMode,
  over: Partial<ResolvedModel> = {},
  extra: Partial<GatewayOptions> = {},
) {
  const gateway = createGateway({
    resolve: async () => ({
      providerId: 'provider-1',
      adapter: kind.adapter(origin()),
      endpoint: kind.endpoint,
      modelId: 'test-model',
      key: KEY,
      mode,
      contextWindow: 200_000,
      egress: newEgress(),
      ...over,
    }),
    ...extra,
  });
  return {
    gateway,
    egress: {
      get closed() {
        return closes.count;
      },
    },
  };
}
const request = (over: Record<string, unknown> = {}) => ({
  providerModelId: 'pm-1',
  system: 'You review code.',
  messages: [{ role: 'user' as const, content: 'Review this diff.' }],
  schema: Review,
  schemaName: 'review',
  ...over,
});
/** The valid answer for a kind and mode, in that kind's own wire format. */
function valid(kind: Kind, mode: ProbeMode): Reply {
  if (kind.replies === messages)
    return mode === 'tool' ? messages.tool(VALID) : messages.text(JSON.stringify(VALID));
  return mode === 'tool'
    ? chat.tool(VALID)
    : kind.name === 'openrouter'
      ? chat.openrouter(JSON.stringify(VALID))
      : chat.content(JSON.stringify(VALID));
}
async function errorOf(promise: Promise<unknown>): Promise<ModelCallError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ModelCallError) return error;
    throw error;
  }
  throw new Error('expected a ModelCallError');
}

describe.each(KINDS)('provider kind: $name', (kind) => {
  it.each(MODES)('returns a value checked against the schema, in the %s mode', async (mode) => {
    script = () => valid(kind, mode);
    const { gateway, egress } = gatewayFor(kind, mode);
    const result = await gateway.complete(request());
    expect(result.output).toEqual(VALID);
    expect(result).toMatchObject({
      mode,
      endpoint: kind.endpoint,
      modelId: 'test-model',
      repaired: false,
    });
    expect(result.usage.input).toBeGreaterThan(0);
    expect(result.usage.output).toBeGreaterThan(0);
    expect(result.exchanges).toHaveLength(1);
    expect(result.exchanges[0]).toMatchObject({ status: 200, redacted: false, truncated: false });
    expect(seen).toHaveLength(1);
    const call = seen[0] as Seen;
    expect(call.path).toBe(kind.path);
    if (kind.auth === 'bearer') expect(call.headers['authorization']).toBe(`Bearer ${KEY}`);
    else {
      expect(call.headers['x-api-key']).toBe(KEY);
      expect(call.headers['authorization']).toBeUndefined();
    }
    expect(call.body['max_tokens']).toBe(4000);
    // The key is a header: it is in no body, sent or received, and the egress was closed.
    expect(JSON.stringify(result.exchanges)).not.toContain(KEY);
    expect(egress.closed).toBe(1);
  });

  it('fails a length stop and does not repair it', async () => {
    script = () =>
      kind.replies === messages
        ? messages.text('{"verdict":"ok","ite', 'max_tokens')
        : chat.content('{"verdict":"ok","ite', 'length');
    for (const mode of MODES) {
      seen = [];
      const error = await errorOf(gatewayFor(kind, mode).gateway.complete(request()));
      expect(error).toMatchObject({ code: 'finish_length', kind: 'terminal' });
      expect(seen).toHaveLength(1);
    }
  });

  it('maps the provider’s refusals to codes and classes', async () => {
    const cases: [Reply, string, string][] = [
      [kind.replies.unauthorized(), 'auth_failed', 'terminal'],
      [kind.replies.rateLimited('17'), 'rate_limited', 'transient'],
      [kind.replies.badRequest(), 'provider_rejected', 'terminal'],
      [
        kind.replies === messages ? messages.overloaded() : chat.unavailable(),
        'provider_unavailable',
        'transient',
      ],
    ];
    for (const [reply, code, klass] of cases) {
      script = () => reply;
      const error = await errorOf(gatewayFor(kind, 'tool').gateway.complete(request()));
      expect(error, `${reply.status}`).toMatchObject({ code, kind: klass });
      expect(error.message).not.toContain(KEY);
      expect(JSON.stringify(error.exchanges)).not.toContain(KEY);
      if (code === 'rate_limited') expect(error.retryAfterSeconds).toBe(17);
    }
  });
});

describe('what the model sends back that is not the schema', () => {
  const chatKind = KINDS[0] as Kind;
  const invalid = { verdict: 'maybe', items: [], summary: 's' };

  it('fails a tool or schema answer that does not match, with no repair', async () => {
    for (const mode of ['tool', 'schema'] as const) {
      seen = [];
      script = () => (mode === 'tool' ? chat.tool(invalid) : chat.content(JSON.stringify(invalid)));
      const error = await errorOf(gatewayFor(chatKind, mode).gateway.complete(request()));
      expect(error).toMatchObject({ code: 'invalid_output', kind: 'terminal' });
      expect(seen).toHaveLength(1);
    }
  });

  it('rejects a key the schema does not name, as the spike did', async () => {
    script = () => chat.tool({ ...VALID, extra: 1 });
    expect((await errorOf(gatewayFor(chatKind, 'tool').gateway.complete(request()))).code).toBe(
      'invalid_output',
    );
  });

  it('repairs a prompt-mode answer once, showing the model its reply and what was wrong', async () => {
    script = (n) =>
      n === 1 ? chat.content('Here is the review: not JSON') : chat.content(JSON.stringify(VALID));
    const result = await gatewayFor(chatKind, 'prompt').gateway.complete(request());
    expect(result).toMatchObject({ output: VALID, repaired: true });
    expect(result.exchanges).toHaveLength(2);
    const roles = ((seen[1] as Seen).body['messages'] as { role: string; content: string }[]).map(
      (m) => m.role,
    );
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(JSON.stringify(seen[1]?.body)).toContain('That reply was not valid');
    expect(result.usage.input).toBeGreaterThan(0);
  });

  it('gives up after the one repair', async () => {
    script = () => chat.content(JSON.stringify(invalid));
    const error = await errorOf(gatewayFor(chatKind, 'prompt').gateway.complete(request()));
    expect(error).toMatchObject({ code: 'invalid_output' });
    expect(seen).toHaveLength(2);
    expect(error.exchanges).toHaveLength(2);
    expect(error.tokens).toBeGreaterThan(0);
  });

  it('does not repair a length stop in the prompt mode either', async () => {
    script = () => chat.content('{"verdict"', 'length');
    expect((await errorOf(gatewayFor(chatKind, 'prompt').gateway.complete(request()))).code).toBe(
      'finish_length',
    );
    expect(seen).toHaveLength(1);
  });

  it('says no_output when the model answers in prose instead of calling the tool', async () => {
    script = () => chat.toolProse();
    expect((await errorOf(gatewayFor(chatKind, 'tool').gateway.complete(request()))).code).toBe(
      'no_output',
    );
    const anthropic = KINDS[4] as Kind;
    script = () => messages.toolProse();
    expect((await errorOf(gatewayFor(anthropic, 'tool').gateway.complete(request()))).code).toBe(
      'no_output',
    );
  });

  it('accepts a fenced JSON block in the prompt mode', async () => {
    script = () => chat.content(`\`\`\`json\n${JSON.stringify(VALID)}\n\`\`\``);
    const result = await gatewayFor(chatKind, 'prompt').gateway.complete(request());
    expect(result).toMatchObject({ output: VALID, repaired: false });
  });
});

describe('the hard caps', () => {
  const kind = KINDS[0] as Kind;

  it('never asks for more than 4,000 output tokens, and passes a smaller ask through', async () => {
    await gatewayFor(kind, 'tool').gateway.complete(request({ maxOutputTokens: 99_999 }));
    await gatewayFor(kind, 'tool').gateway.complete(request({ maxOutputTokens: 700 }));
    expect(seen.map((s) => s.body['max_tokens'])).toEqual([4000, 700]);
  });

  it('stops on the input cap before any request: 70 % of the window, at most 100,000 tokens', async () => {
    const big = 'x'.repeat(40_000 * 4);
    const small = gatewayFor(kind, 'tool', { contextWindow: 8_000 });
    const error = await errorOf(
      small.gateway.complete(request({ messages: [{ role: 'user', content: big }] })),
    );
    expect(error).toMatchObject({ code: 'over_input_cap', kind: 'budget' });
    expect(seen).toHaveLength(0);
    expect(small.egress.closed).toBe(1);
    // The same prompt fits a model with a large window, and a caller may tighten the cap.
    await gatewayFor(kind, 'tool', { contextWindow: 1_000_000 }).gateway.complete(
      request({ messages: [{ role: 'user', content: big }] }),
    );
    expect(seen).toHaveLength(1);
    const tight = gatewayFor(kind, 'tool', { contextWindow: 1_000_000 });
    expect(
      (
        await errorOf(
          tight.gateway.complete(
            request({ messages: [{ role: 'user', content: big }], maxInputTokens: 10_000 }),
          ),
        )
      ).code,
    ).toBe('over_input_cap');
    // An unknown window gets the conservative cap.
    const unknown = gatewayFor(kind, 'tool', { contextWindow: null });
    expect(
      (
        await errorOf(
          unknown.gateway.complete(request({ messages: [{ role: 'user', content: big }] })),
        )
      ).code,
    ).toBe('over_input_cap');
  });

  it('takes the caller’s own token count over the estimate', async () => {
    const error = await errorOf(
      gatewayFor(kind, 'tool', { contextWindow: 8_000 }).gateway.complete(
        request({ inputTokensEstimate: 6_000 }),
      ),
    );
    expect(error.code).toBe('over_input_cap');
    await gatewayFor(kind, 'tool', { contextWindow: 8_000 }).gateway.complete(
      request({ inputTokensEstimate: 5_000 }),
    );
  });

  it('fails a call that takes too long, and a call that is cancelled', async () => {
    script = () => 'hang';
    expect(
      (await errorOf(gatewayFor(kind, 'tool').gateway.complete(request({ timeoutMs: 250 })))).code,
    ).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const cancelled = await errorOf(
      gatewayFor(kind, 'tool').gateway.complete(
        request({ signal: controller.signal, timeoutMs: 5_000 }),
      ),
    );
    expect(cancelled.code).toBe('cancelled');
  });
});

describe('the per-provider limit', () => {
  const kind = KINDS[0] as Kind;

  it('holds calls to one provider to its ceiling, and not other providers', async () => {
    delayMs = 80;
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6_000,
      burst: 100,
      maxConcurrent: 1,
      maxWaitMs: 5_000,
    });
    const one = gatewayFor(kind, 'tool', {}, { limiter });
    await Promise.all([
      one.gateway.complete(request()),
      one.gateway.complete(request()),
      one.gateway.complete(request()),
    ]);
    expect(peak).toBe(1);
    expect(seen).toHaveLength(3);
    peak = 0;
    const a = gatewayFor(kind, 'tool', { providerId: 'a' }, { limiter });
    const b = gatewayFor(kind, 'tool', { providerId: 'b' }, { limiter });
    await Promise.all([a.gateway.complete(request()), b.gateway.complete(request())]);
    expect(peak).toBe(2);
  });

  it('fails with queue_timeout when the provider stays busy past the patience', async () => {
    delayMs = 400;
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6_000,
      burst: 100,
      maxConcurrent: 1,
      maxWaitMs: 100,
    });
    const g = gatewayFor(kind, 'tool', {}, { limiter });
    const first = g.gateway.complete(request());
    await new Promise((resolve) => setTimeout(resolve, 30));
    const error = await errorOf(g.gateway.complete(request()));
    expect(error).toMatchObject({ code: 'queue_timeout', kind: 'transient' });
    await first;
    expect(seen).toHaveLength(1);
  });

  it('gives the turn back even when the call fails', async () => {
    script = () => chat.unavailable();
    const limiter = new ProviderLimiter({
      requestsPerMinute: 6_000,
      burst: 100,
      maxConcurrent: 1,
      maxWaitMs: 500,
    });
    const g = gatewayFor(kind, 'tool', {}, { limiter });
    await errorOf(g.gateway.complete(request()));
    await errorOf(g.gateway.complete(request()));
    expect(limiter.inFlight('provider-1')).toBe(0);
  });
});

describe('the record of what crossed the wire', () => {
  const kind = KINDS[0] as Kind;

  it('applies the redaction hook to every stored copy, and says so', async () => {
    const redact = (text: string) =>
      text.replaceAll('Review this diff.', '[REDACTED]').replaceAll('src/a.ts', '[PATH]');
    const result = await gatewayFor(kind, 'tool', {}, { redact }).gateway.complete(request());
    const text = JSON.stringify(result.exchanges);
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('Review this diff.');
    expect(result.exchanges.every((e) => e.redacted)).toBe(true);
    // The model still got the real prompt: the hook is for the copy that is kept.
    expect(JSON.stringify(seen[0]?.body)).toContain('Review this diff.');
  });

  it('cuts an oversized copy to fit an artefact and marks it', async () => {
    script = () => chat.content(JSON.stringify({ ...VALID, summary: 'y'.repeat(1_500_000) }));
    const long = z.strictObject({
      verdict: z.string(),
      items: z.array(z.unknown()),
      summary: z.string(),
    });
    const result = await gatewayFor(kind, 'schema').gateway.complete(request({ schema: long }));
    const exchange = result.exchanges[0];
    expect(exchange?.truncated).toBe(true);
    expect(exchange?.response.length).toBeLessThan(950_000);
    expect(exchange?.response.endsWith('[truncated]')).toBe(true);
  });

  it('keeps the exchanges of a failed call too', async () => {
    script = () => chat.unauthorized();
    const error = await errorOf(gatewayFor(kind, 'tool').gateway.complete(request()));
    expect(error.exchanges).toHaveLength(1);
    expect(error.exchanges[0]).toMatchObject({ status: 401 });
  });
});

describe('secrets in the prompt (WP 1-22)', () => {
  const kind = KINDS[0] as Kind;
  const secret = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5'.slice(0, 36)}`;

  it('withholds them before the request is built, counts them, and never sends them', async () => {
    const scrub = (text: string) => redactSecrets(text);
    const { gateway } = gatewayFor(kind, 'tool', {}, { scrub });
    const result = await gateway.complete(
      request({
        system: `You review code. Token in the system prompt: ${secret}`,
        messages: [
          { role: 'user', content: `+GITHUB_TOKEN=${secret}\n+x = 1` },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: `again ${secret}` },
        ],
      }),
    );
    expect(JSON.stringify(seen)).not.toContain(secret);
    expect(JSON.stringify(seen[0]?.body)).toContain('[REDACTED:github-token]');
    expect(result.redactions).toEqual({ total: 3, byRule: { 'github-token': 3 } });
    // What is kept is what was sent: no secret in the record either.
    expect(JSON.stringify(result.exchanges)).not.toContain(secret);
  });

  it('counts nothing when there is nothing to withhold, and without a hook sends the text as given', async () => {
    const clean = await gatewayFor(
      kind,
      'tool',
      {},
      { scrub: (t) => redactSecrets(t) },
    ).gateway.complete(request());
    expect(clean.redactions).toEqual({ total: 0, byRule: {} });
    const raw = await gatewayFor(kind, 'tool').gateway.complete(request({ system: `x ${secret}` }));
    expect(raw.redactions.total).toBe(0);
    expect(JSON.stringify(seen.at(-1)?.body)).toContain(secret);
  });

  it('sizes the input cap on what is sent, after withholding', async () => {
    const big = `${secret} ${'y '.repeat(5)}`;
    const result = await gatewayFor(
      kind,
      'tool',
      {},
      { scrub: (t) => redactSecrets(t) },
    ).gateway.complete(request({ messages: [{ role: 'user', content: big }] }));
    expect(result.redactions.total).toBe(1);
  });
});

describe('what the runner sees', () => {
  const kind = KINDS[0] as Kind;

  it('turns every failure into a StepFailure the retry policy understands', async () => {
    script = () => chat.rateLimited();
    const transient = await errorOf(gatewayFor(kind, 'tool').gateway.complete(request()));
    const step = transient.toStepFailure();
    expect(step).toMatchObject({ kind: 'transient', reason: 'provider_rate_limited' });
    expect(
      decideFailure({ error: step, attempt: 1, maxAttempts: 3, aborted: false }),
    ).toMatchObject({ action: 'retry' });
    expect(
      decideFailure({ error: step, attempt: 3, maxAttempts: 3, aborted: false }),
    ).toMatchObject({ action: 'finish', status: 'failed' });

    script = () => chat.content('{"verdict"', 'length');
    const terminal = (
      await errorOf(gatewayFor(kind, 'tool').gateway.complete(request()))
    ).toStepFailure();
    expect(
      decideFailure({ error: terminal, attempt: 1, maxAttempts: 3, aborted: false }),
    ).toMatchObject({ action: 'finish', status: 'failed', stopReason: 'provider_finish_length' });

    const budget = (
      await errorOf(
        gatewayFor(kind, 'tool', { contextWindow: 8_000 }).gateway.complete(
          request({ inputTokensEstimate: 9_000 }),
        ),
      )
    ).toStepFailure();
    expect(
      decideFailure({ error: budget, attempt: 1, maxAttempts: 3, aborted: false }),
    ).toMatchObject({ action: 'finish', status: 'budget_stopped' });
  });

  it('refuses an address the egress rule does not allow', async () => {
    const error = await errorOf(
      createGateway({
        resolve: async () => ({
          providerId: 'p',
          adapter: {
            wire: 'openai_compatible',
            kind: 'openai-compatible',
            baseUrl: `${origin()}/v1`,
          },
          endpoint: 'chat',
          modelId: 'm',
          key: KEY,
          mode: 'tool',
          contextWindow: 100_000,
          egress: createEgress({ rules: [] }),
        }),
      }).complete(request()),
    );
    expect(error).toMatchObject({ code: 'egress_refused', kind: 'terminal' });
    expect(seen).toHaveLength(0);
  });

  it('sends no credential to a server that takes none', async () => {
    await gatewayFor(KINDS[5] as Kind, 'tool', { key: null }).gateway.complete(request());
    expect(seen[0]?.headers['authorization']).toBeUndefined();
  });

  it('passes a resolve failure on untouched, with no request made', async () => {
    const gateway = createGateway({
      resolve: async () => {
        throw new Error('not bindable: never_probed');
      },
    });
    await expect(gateway.complete(request())).rejects.toThrow('not bindable: never_probed');
    expect(seen).toHaveLength(0);
  });
});
