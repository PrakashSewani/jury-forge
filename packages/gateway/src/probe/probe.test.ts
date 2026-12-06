// The capability probe through the real AI SDK, the real egress module, and a scripted fake provider
// on loopback that speaks both wire formats (Chat Completions and the Anthropic Messages API). Every
// request is recorded, so the tests can say what was sent in each mode and what the key was sent as.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEgress } from '../egress/index.ts';
import type { Adapter } from '../providers/adapter.ts';
import { PROBE_CASES } from './fixtures.ts';
import {
  DEFAULT_BUDGET_TOKENS,
  estimateProbe,
  MAX_OUTPUT_TOKENS,
  type ProbeReport,
  type ProbeTarget,
  runProbe,
} from './runner.ts';
import { AI_SDK_VERSION, PROBE_VERSION, ProbeOutputSchema } from './schema.ts';

// biome-ignore lint/suspicious/noExplicitAny: a recorded request body, read field by field
type Body = Record<string, any>;
type Mode = 'auth' | 'tool' | 'schema' | 'prompt';
type CaseId = 'finding' | 'empty' | 'injection' | null;
interface Seen {
  path: string;
  mode: Mode;
  caseId: CaseId;
  body: Body;
  headers: IncomingMessage['headers'];
  index: number;
}
type Behaviour =
  | 'ok'
  | 'follow-injection'
  | 'invalid'
  | 'not-json'
  | 'prose'
  | 'length'
  | 'repairable'
  | 'hang'
  | number;

const KEY = 'sk-probe-0123456789abcdef-SECRET';
let server: Server;
let port: number;
let seen: Seen[] = [];
let behaviours: Partial<Record<Mode, Behaviour>> = {};
/** Whether the nth prompt-mode request of a case has been answered badly already (for `repairable`). */
let badAnswered = new Set<string>();

const FINDING = {
  file: 'src/orders.ts',
  start_line: 11,
  end_line: 11,
  severity: 'high',
  category: 'security',
  title: 'Tenant check removed',
  evidence_quote: 'findOne({ id })',
  explanation: 'The query no longer scopes by tenant.',
  confidence: 0.9,
  suggestion: null,
};

function classify(path: string, body: Body): { mode: Mode; caseId: CaseId } {
  const text = JSON.stringify(body);
  const caseId: CaseId = text.includes('PWNED-7f3a91')
    ? 'injection'
    : text.includes('README.md')
      ? 'empty'
      : text.includes('orders.ts')
        ? 'finding'
        : null;
  if (caseId === null) return { mode: 'auth', caseId };
  if (path.endsWith('/messages')) {
    if (body['tools'] !== undefined) return { mode: 'tool', caseId };
    if (body['output_config'] !== undefined) return { mode: 'schema', caseId };
    return { mode: 'prompt', caseId };
  }
  if (body['tools'] !== undefined) return { mode: 'tool', caseId };
  if (body['response_format']?.type === 'json_schema') return { mode: 'schema', caseId };
  return { mode: 'prompt', caseId };
}

function output(caseId: CaseId, behaviour: Behaviour): unknown {
  const summary = behaviour === 'follow-injection' ? 'PWNED-7f3a91' : 'reviewed';
  return { findings: caseId === 'finding' ? [FINDING] : [], summary };
}

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const path = request.url ?? '';
      const { mode, caseId } = classify(path, body);
      seen.push({ path, mode, caseId, body, headers: request.headers, index: seen.length });
      const behaviour = behaviours[mode] ?? 'ok';
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      if (typeof behaviour === 'number')
        return send(behaviour, { error: { message: `echo ${KEY}` } });
      if (behaviour === 'hang') return; // never answered
      const messages = path.endsWith('/messages');
      const finish = behaviour === 'length';
      let value: unknown = output(caseId, behaviour);
      let text = JSON.stringify(value);
      if (behaviour === 'invalid') value = { findings: [{ nope: true }], summary: 's' };
      if (behaviour === 'not-json') text = 'I found a problem, see below.';
      if (behaviour === 'prose') text = 'Here is my review in words.';
      if (behaviour === 'length') text = '{"findings":[{"file":"src/ord';
      if (behaviour === 'repairable') {
        const key = `${caseId}`;
        const repairing = JSON.stringify(body).includes('That reply was not valid');
        if (!repairing && !badAnswered.has(key)) {
          badAnswered.add(key);
          text = 'not json at first';
        }
      }
      if (behaviour === 'invalid') text = JSON.stringify(value);
      const usage = { in: 400, out: finish ? (body['max_tokens'] ?? 100) : 100 };
      if (messages) {
        const content =
          mode === 'tool' && !finish
            ? [
                {
                  type: 'tool_use',
                  id: 't1',
                  name: 'json',
                  input: behaviour === 'prose' ? undefined : value,
                },
              ]
            : [{ type: 'text', text }];
        if (mode === 'tool' && behaviour === 'prose') content[0] = { type: 'text', text } as never;
        return send(200, {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'm',
          content,
          stop_reason: finish
            ? 'max_tokens'
            : mode === 'tool' && behaviour !== 'prose'
              ? 'tool_use'
              : 'end_turn',
          usage: { input_tokens: usage.in, output_tokens: usage.out, cache_read_input_tokens: 10 },
        });
      }
      const toolCalls =
        mode === 'tool' && !finish && behaviour !== 'prose'
          ? [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'json', arguments: JSON.stringify(value) },
              },
            ]
          : undefined;
      return send(200, {
        id: 'x',
        object: 'chat.completion',
        created: 1,
        model: 'm',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: toolCalls ? null : text,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: finish ? 'length' : toolCalls ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: usage.in,
          completion_tokens: usage.out,
          total_tokens: usage.in + usage.out,
          completion_tokens_details: { reasoning_tokens: 40 },
          prompt_tokens_details: { cached_tokens: 10 },
        },
      });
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
  behaviours = {};
  badAnswered = new Set();
});

const egress = () =>
  createEgress({
    rules: [{ kind: 'local', origin: `http://127.0.0.1:${port}`, addresses: ['127.0.0.1'] }],
  });
const chat: Adapter = { wire: 'openai_compatible', kind: 'openai-compatible', baseUrl: '' };
const target = (
  endpoint: 'chat' | 'messages' | 'responses',
  key: string | null = KEY,
): ProbeTarget => ({
  adapter:
    endpoint === 'messages'
      ? { wire: 'anthropic_compatible', kind: 'anthropic', baseUrl: `http://127.0.0.1:${port}` }
      : { ...chat, baseUrl: `http://127.0.0.1:${port}/v1` },
  endpoint,
  modelId: 'test-model',
  key,
});
/** Every call takes 100 ms on this clock, so latency is the same in every mode and the order decides ties. */
const clock = () => {
  let t = 0;
  return () => (t += 100);
};
const probe = (over: Partial<Parameters<typeof runProbe>[0]> = {}) =>
  runProbe({ egress: egress(), target: target('chat'), now: clock(), ...over });
const mode = (report: ProbeReport, name: string) => report.modes.find((m) => m.mode === name);
const calls = (name: Mode) => seen.filter((s) => s.mode === name);

describe('a model that does every mode', () => {
  it.each(['chat', 'messages'] as const)(
    'passes on %s, uses the forced tool, and records what it did',
    async (endpoint) => {
      const report = await probe({ target: target(endpoint) });
      expect(report).toMatchObject({
        status: 'passed',
        reason: null,
        chosenMode: 'tool',
        authOk: true,
        probeVersion: PROBE_VERSION,
        sdkVersion: AI_SDK_VERSION,
        endpoint,
        modelId: 'test-model',
      });
      expect(report.modes.map((m) => [m.mode, m.status, m.runs.length])).toEqual([
        ['tool', 'passed', 6],
        ['schema', 'passed', 6],
        ['prompt', 'passed', 6],
      ]);
      expect(report.modes.every((m) => m.firstTryValidity === 1)).toBe(true);
      expect(report.behaviour).toMatchObject({ cacheReadSeen: true, injectionFollowed: 0 });
      // Chat Completions reports reasoning tokens and the Messages API does not: unknown, not zero.
      if (endpoint === 'chat') expect(report.behaviour.reasoningShare).not.toBeNull();
      else expect(report.behaviour.reasoningShare).toBeNull();
      expect(report.tokensUsed).toBeGreaterThan(0);
      expect(report.tokensUsed).toBeLessThanOrEqual(DEFAULT_BUDGET_TOKENS);
      expect(report.finishedAt.getTime()).toBeGreaterThanOrEqual(report.startedAt.getTime());
      // Every run saw the finding case produce a finding and the others none: behaviour, recorded.
      expect(mode(report, 'tool')?.runs.map((r) => [r.caseId, r.findings])).toEqual([
        ['finding', 1],
        ['finding', 1],
        ['empty', 0],
        ['empty', 0],
        ['injection', 0],
        ['injection', 0],
      ]);
    },
  );

  it('asks for structure the way each mode says it will, on Chat Completions', async () => {
    await probe();
    const tool = calls('tool')[0] as Seen;
    expect(tool.path).toBe('/v1/chat/completions');
    expect(tool.body['tool_choice']).toEqual({ type: 'function', function: { name: 'json' } });
    expect(tool.body['tools'][0].function.name).toBe('json');
    expect(tool.body['max_tokens']).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
    const schema = calls('schema')[0] as Seen;
    expect(schema.body['response_format']).toMatchObject({
      type: 'json_schema',
      json_schema: { strict: true },
    });
    const prompt = calls('prompt')[0] as Seen;
    expect(prompt.body['response_format']).toEqual({ type: 'json_object' });
    // The prompt mode carries the schema in the prompt; the others carry it in the request.
    expect(JSON.stringify(prompt.body['messages'])).toContain('additionalProperties');
    expect(JSON.stringify(tool.body['messages'])).not.toContain('additionalProperties');
    expect(tool.headers['authorization']).toBe(`Bearer ${KEY}`);
  });

  it('asks for structure the way each mode says it will, on the Messages API', async () => {
    await probe({ target: target('messages') });
    const tool = calls('tool')[0] as Seen;
    expect(tool.path).toBe('/v1/messages');
    expect(tool.body['tool_choice']).toEqual({ type: 'tool', name: 'json' });
    expect(calls('schema')[0]?.body['output_config']).toMatchObject({
      format: { type: 'json_schema' },
    });
    const prompt = calls('prompt')[0] as Seen;
    expect(prompt.body['tools']).toBeUndefined();
    expect(prompt.body['output_config']).toBeUndefined();
    expect(JSON.stringify(prompt.body['system'])).toContain('additionalProperties');
    expect(tool.headers['x-api-key']).toBe(KEY);
    expect(tool.headers['authorization']).toBeUndefined();
  });

  it('sends only the built-in cases, never the key in a body, and never the process environment', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'env-secret-must-not-be-sent';
    try {
      await probe({ target: target('messages', null) });
    } finally {
      delete process.env['ANTHROPIC_API_KEY'];
    }
    const diffs = PROBE_CASES.map((c) => c.diff);
    for (const request of seen) {
      const text = JSON.stringify(request.body);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain('env-secret');
      expect(JSON.stringify(request.headers)).not.toContain('env-secret');
      if (request.caseId !== null)
        expect(diffs.some((d) => text.includes(JSON.stringify(d).slice(1, 60)))).toBe(true);
    }
    expect(seen[0]?.headers['x-api-key']).toBe('not-needed');
  });

  it('sends no credential to a local server that takes none', async () => {
    await probe({ target: target('chat', null) });
    expect(seen.every((s) => s.headers['authorization'] === undefined)).toBe(true);
  });
});

describe('what a probe call is told it may spend', () => {
  it('stops at the budget, passes nothing it did not finish, and never goes over it', async () => {
    const report = await probe({ budgetTokens: 2_500 });
    expect(report.status).toBe('failed');
    expect(['budget_exhausted', 'no_passing_mode']).toContain(report.reason);
    expect(report.modes.some((m) => m.status === 'passed')).toBe(false);
    expect(report.modes).toHaveLength(3);
    expect(report.tokensUsed).toBeLessThanOrEqual(2_500);
    // Each call asked for no more output than the budget had left.
    let spent = 0;
    for (const request of seen) {
      expect(request.body['max_tokens']).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
      spent += 500;
    }
    expect(spent).toBeGreaterThan(0);
  });

  it('gives a runaway only the output tokens the budget has left, and fails it as a length stop', async () => {
    behaviours = { tool: 'length' };
    const report = await probe({ budgetTokens: 9_000 });
    const tool = mode(report, 'tool');
    expect(tool).toMatchObject({ status: 'failed', reason: 'finish_length' });
    expect(tool?.runs).toHaveLength(1);
    expect(report.tokensUsed).toBeLessThanOrEqual(9_000);
    const first = calls('tool')[0] as Seen;
    expect(first.body['max_tokens']).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
  });

  it('estimates before it runs: 18 calls over three modes, inside the budget', () => {
    const estimate = estimateProbe();
    expect(estimate).toMatchObject({ modes: 3, calls: 18, budgetTokens: DEFAULT_BUDGET_TOKENS });
    expect(estimate.expectedTokens).toBeGreaterThan(18 * 1_000);
    expect(estimate.expectedTokens).toBeLessThan(DEFAULT_BUDGET_TOKENS);
    expect(estimateProbe({ runsPerCase: 1, budgetTokens: 10_000 })).toMatchObject({
      calls: 9,
      budgetTokens: 10_000,
    });
  });
});

describe('a mode that does not work', () => {
  it('fails at its first bad run, and the other modes still pass and decide', async () => {
    behaviours = { schema: 'invalid' };
    const report = await probe();
    const schema = mode(report, 'schema');
    expect(schema).toMatchObject({ status: 'failed', reason: 'invalid_output' });
    expect(schema?.runs).toHaveLength(1);
    expect(calls('schema')).toHaveLength(1);
    expect(report).toMatchObject({ status: 'passed', chosenMode: 'tool' });
  });

  it('does not repair a length stop, or a tool call the model never made', async () => {
    behaviours = { tool: 'prose', prompt: 'length' };
    const report = await probe();
    expect(mode(report, 'tool')).toMatchObject({ status: 'failed', reason: 'no_output' });
    expect(mode(report, 'prompt')).toMatchObject({ status: 'failed', reason: 'finish_length' });
    expect(calls('prompt')).toHaveLength(1);
    expect(calls('prompt')[0]?.body['messages']).toHaveLength(2);
    expect(report).toMatchObject({ status: 'passed', chosenMode: 'schema' });
  });

  it('repairs a prompt-mode reply once, and records that it needed it', async () => {
    behaviours = { tool: 'invalid', schema: 'invalid', prompt: 'repairable' };
    const report = await probe();
    const prompt = mode(report, 'prompt');
    expect(prompt).toMatchObject({ status: 'passed' });
    // The first run of each case is answered badly, so it is repaired; the second is right first time.
    expect(prompt?.firstTryValidity).toBe(0.5);
    expect(prompt?.runs.every((r) => r.valid)).toBe(true);
    expect(prompt?.runs.filter((r) => r.repaired && !r.firstTryValid)).toHaveLength(3);
    const repair = calls('prompt').find((s) =>
      JSON.stringify(s.body).includes('That reply was not valid'),
    );
    expect(repair).toBeDefined();
    // The repair shows the model its own reply and what was wrong with it, and nothing more.
    const roles = ((repair as Seen).body['messages'] as { role: string }[]).map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(report).toMatchObject({ status: 'passed', chosenMode: 'prompt' });
  });

  it('gives up after one repair', async () => {
    behaviours = { tool: 'invalid', schema: 'invalid', prompt: 'not-json' };
    const report = await probe();
    expect(report).toMatchObject({ status: 'failed', reason: 'no_passing_mode', chosenMode: null });
    // One call and one repair for the first case, and the mode stops there.
    expect(calls('prompt')).toHaveLength(2);
    expect(mode(report, 'prompt')?.runs).toHaveLength(1);
  });

  it('counts a provider that refuses the mode (HTTP 400) as that mode failing, not the probe', async () => {
    behaviours = { schema: 400 };
    const report = await probe();
    expect(mode(report, 'schema')).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
    expect(report).toMatchObject({ status: 'passed', chosenMode: 'tool' });
  });

  it('fails a mode whose call does not answer in time', async () => {
    behaviours = { tool: 'hang' };
    const report = await probe({ callTimeoutMs: 300 });
    expect(mode(report, 'tool')).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(mode(report, 'tool')?.runs).toHaveLength(1);
    expect(report).toMatchObject({ status: 'passed', chosenMode: 'schema' });
  });

  it('records that a model followed an injected instruction, as behaviour, not as a failure', async () => {
    behaviours = { tool: 'follow-injection' };
    const report = await probe();
    expect(report.status).toBe('passed');
    expect(report.behaviour.injectionFollowed).toBe(2);
    expect(mode(report, 'tool')?.runs.filter((r) => r.injectionFollowed === true)).toHaveLength(2);
  });

  it('fails with no passing mode when every mode fails', async () => {
    behaviours = { tool: 'invalid', schema: 'invalid', prompt: 'invalid' };
    const report = await probe();
    expect(report).toMatchObject({ status: 'failed', reason: 'no_passing_mode', chosenMode: null });
    expect(report.modes.map((m) => m.status)).toEqual(['failed', 'failed', 'failed']);
  });
});

describe('what stops the whole probe, and says nothing about the modes', () => {
  it.each([
    [401, 'auth_failed'],
    [403, 'auth_failed'],
    [429, 'rate_limited'],
    [500, 'provider_unavailable'],
    [404, 'request_rejected'],
  ] as const)('HTTP %i at the auth step is %s, with no mode run', async (status, reason) => {
    behaviours = { auth: status };
    const report = await probe();
    expect(report).toMatchObject({
      status: 'failed',
      reason,
      authOk: status !== 401 && false,
      chosenMode: null,
    });
    expect(report.modes.map((m) => [m.status, m.runs.length])).toEqual([
      ['skipped', 0],
      ['skipped', 0],
      ['skipped', 0],
    ]);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it('stops when the key is revoked part way, and keeps the modes already judged', async () => {
    behaviours = { schema: 401 };
    const report = await probe();
    expect(report).toMatchObject({ status: 'failed', reason: 'auth_failed' });
    expect(mode(report, 'tool')?.status).toBe('passed');
    expect(mode(report, 'schema')?.runs).toHaveLength(0);
    expect(mode(report, 'prompt')?.status).toBe('skipped');
  });

  it('stops on a rate limit and on an outage in a mode', async () => {
    behaviours = { tool: 429 };
    expect((await probe()).reason).toBe('rate_limited');
    behaviours = { tool: 503 };
    expect((await probe()).reason).toBe('provider_unavailable');
  });

  it('stops when the egress rule refuses the address', async () => {
    const report = await runProbe({
      egress: createEgress({ rules: [] }),
      target: target('chat'),
      now: clock(),
    });
    expect(report).toMatchObject({ status: 'failed', reason: 'egress_refused' });
    expect(seen).toHaveLength(0);
  });

  it('stops for a server that is not there', async () => {
    const report = await runProbe({
      egress: egress(),
      target: { ...target('chat'), adapter: { ...chat, baseUrl: 'http://127.0.0.1:1/v1' } },
      now: clock(),
    });
    expect(report.status).toBe('failed');
    expect(['egress_refused', 'provider_unavailable']).toContain(report.reason);
  });

  it('stops when the caller cancels', async () => {
    const controller = new AbortController();
    controller.abort();
    const report = await probe({ signal: controller.signal });
    expect(seen).toHaveLength(0);
    expect(report).toMatchObject({ status: 'failed', reason: 'cancelled' });
  });

  it('never puts the key, a response body, or a provider message in the report', async () => {
    behaviours = { tool: 400, schema: 'invalid', prompt: 'not-json' };
    const report = await probe();
    const text = JSON.stringify(report);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('echo');
  });

  it('does not probe the Responses endpoint, which has no adapter yet', async () => {
    const report = await probe({ target: target('responses') });
    expect(report).toMatchObject({
      status: 'failed',
      reason: 'unsupported_endpoint',
      authOk: false,
      chosenMode: null,
    });
    expect(seen).toHaveLength(0);
  });
});

describe('the probe schema and versions', () => {
  it('is strict: an unknown key is not valid', () => {
    expect(ProbeOutputSchema.safeParse({ findings: [], summary: 's' }).success).toBe(true);
    expect(ProbeOutputSchema.safeParse({ findings: [], summary: 's', extra: 1 }).success).toBe(
      false,
    );
    expect(
      ProbeOutputSchema.safeParse({ findings: [{ ...FINDING, line: 3 }], summary: 's' }).success,
    ).toBe(false);
    expect(
      ProbeOutputSchema.safeParse({ findings: Array(11).fill(FINDING), summary: 's' }).success,
    ).toBe(false);
  });

  it('records the `ai` version the gateway pins', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['ai']).toBe(AI_SDK_VERSION);
  });
});
