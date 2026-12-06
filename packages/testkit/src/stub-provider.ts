// The stub provider (WP 1-21): a deterministic, scripted model server for tests and for `pnpm dev:stub`,
// so the pipeline runs offline with no key and no network. It speaks the two wire formats the gateway
// uses (OpenAI Chat Completions and the Anthropic Messages API) and lists models for both.
//
// By default it answers any structured request with a *valid* value generated from the schema the
// request carries: the forced tool's parameters, the response format's schema, or the schema written
// into the prompt. A rule scripts something else for a request that matches: a chosen value, a
// failure (a status, a length stop, prose, an invalid answer), a delay, or silence. A rule's replies
// are used in order, one per matching request, and the last repeats. Test code only.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
  /** `chat` or `messages`; `models` for a model list. */
  route: 'chat' | 'messages' | 'models' | 'other';
  /** How the request asks for structure. */
  mode: 'tool' | 'schema' | 'prompt' | 'none';
  /** The JSON Schema the request carries, when it carries one. */
  schema: unknown;
  /** The text of the whole body, for matching. */
  text: string;
}

export type StubReply =
  /** A valid answer: the given value, or one generated from the request's schema. */
  | { kind: 'ok'; value?: unknown | ((request: StubRequest) => unknown) }
  /** An HTTP failure. */
  | { kind: 'status'; status: number; headers?: Record<string, string>; body?: unknown }
  /** The answer is cut off (`finish=length`). */
  | { kind: 'length' }
  /** Prose where structure was asked for. */
  | { kind: 'prose' }
  /** JSON that does not match the schema. */
  | { kind: 'invalid' }
  /** Never answers. */
  | { kind: 'hang' }
  /** Waits, then replies. */
  | { kind: 'delay'; ms: number; reply: StubReply };

export interface StubRule {
  /** The request matches when this returns true, or when its text includes the string. */
  when?: ((request: StubRequest) => boolean) | string;
  replies: StubReply | readonly StubReply[];
}

export interface StubOptions {
  port?: number;
  host?: string;
  models?: readonly string[];
  /** When set, requests must carry it (`Bearer` or `x-api-key`), else 401. */
  key?: string | null;
  rules?: readonly StubRule[];
}

export interface StubProvider {
  readonly url: string;
  readonly port: number;
  /** Every request received, in order. */
  readonly requests: StubRequest[];
  /** Adds a rule, ahead of the ones already there. */
  script(rule: StubRule): void;
  clear(): void;
  stop(): Promise<void>;
}

export const DEFAULT_STUB_MODELS = ['stub-chat', 'stub-reasoner'] as const;

/** A value that satisfies a JSON Schema, chosen the same way every time. */
export function generateValue(schema: unknown, depth = 0): unknown {
  if (typeof schema !== 'object' || schema === null || depth > 8) return null;
  const s = schema as Record<string, unknown>;
  if ('const' in s) return s['const'];
  if (Array.isArray(s['enum']) && s['enum'].length > 0) return s['enum'][0];
  for (const key of ['anyOf', 'oneOf']) {
    const options = s[key];
    if (Array.isArray(options) && options.length > 0) {
      const first = options.find((o) => (o as { type?: unknown }).type !== 'null') ?? options[0];
      return generateValue(first, depth + 1);
    }
  }
  if (Array.isArray(s['allOf'])) {
    return Object.assign({}, ...s['allOf'].map((part) => generateValue(part, depth + 1) as object));
  }
  const type = Array.isArray(s['type'])
    ? (s['type'].find((t) => t !== 'null') ?? 'null')
    : s['type'];
  switch (type) {
    case 'object': {
      const properties = (s['properties'] ?? {}) as Record<string, unknown>;
      const required = new Set(Array.isArray(s['required']) ? (s['required'] as string[]) : []);
      const out: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(properties)) {
        if (required.has(name)) out[name] = generateValue(sub, depth + 1);
      }
      return out;
    }
    case 'array': {
      const min = typeof s['minItems'] === 'number' ? s['minItems'] : 0;
      return Array.from({ length: min }, () => generateValue(s['items'], depth + 1));
    }
    case 'string': {
      const min = typeof s['minLength'] === 'number' ? s['minLength'] : 0;
      return 'stub'.padEnd(Math.max(4, min), 'x');
    }
    case 'integer':
    case 'number': {
      const min = typeof s['minimum'] === 'number' ? s['minimum'] : 0;
      return Math.max(min, type === 'integer' ? 1 : 0.5) >
        (typeof s['maximum'] === 'number' ? s['maximum'] : Infinity)
        ? min
        : Math.max(min, type === 'integer' ? 1 : 0.5);
    }
    case 'boolean':
      return false;
    default:
      return null;
  }
}

/** The schema a request carries, and how it asks for it. */
function schemaOf(
  body: Record<string, unknown>,
  route: StubRequest['route'],
): { mode: StubRequest['mode']; schema: unknown } {
  const tools = body['tools'];
  if (Array.isArray(tools) && tools.length > 0) {
    const first = tools[0] as { function?: { parameters?: unknown }; input_schema?: unknown };
    return { mode: 'tool', schema: first.function?.parameters ?? first.input_schema };
  }
  const format = body['response_format'] as
    | { type?: string; json_schema?: { schema?: unknown } }
    | undefined;
  if (format?.type === 'json_schema') return { mode: 'schema', schema: format.json_schema?.schema };
  const config = body['output_config'] as { format?: { schema?: unknown } } | undefined;
  if (config?.format !== undefined) return { mode: 'schema', schema: config.format.schema };
  // The prompt mode writes the schema into the system prompt, after a fixed sentence.
  const text = JSON.stringify(body['system'] ?? body['messages'] ?? '');
  const marker = 'matches this JSON Schema exactly.';
  const at = text.indexOf(marker);
  if (at >= 0) {
    const raw = text.slice(at + marker.length);
    const start = raw.indexOf('{');
    for (let end = raw.length; end > start && start >= 0; end -= 1) {
      try {
        const unescaped = JSON.parse(
          `"${raw.slice(start, end).replace(/\\n/g, '').replace(/\\"/g, '\\"')}"`,
        ) as string;
        return { mode: 'prompt', schema: JSON.parse(unescaped) };
      } catch {
        // try a shorter slice
      }
    }
    return { mode: 'prompt', schema: undefined };
  }
  return { mode: route === 'chat' || route === 'messages' ? 'none' : 'none', schema: undefined };
}

export async function startStubProvider(options: StubOptions = {}): Promise<StubProvider> {
  const requests: StubRequest[] = [];
  const rules: StubRule[] = [...(options.rules ?? [])];
  const counts = new Map<StubRule, number>();
  const models = options.models ?? DEFAULT_STUB_MODELS;

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void handle(request, response, Buffer.concat(chunks).toString('utf8'));
    });
  });

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    raw: string,
  ): Promise<void> {
    const path = (request.url ?? '').split('?')[0] ?? '';
    const route: StubRequest['route'] = path.endsWith('/chat/completions')
      ? 'chat'
      : path.endsWith('/messages')
        ? 'messages'
        : path.endsWith('/models')
          ? 'models'
          : 'other';
    let body: Record<string, unknown> = {};
    try {
      body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      body = {};
    }
    const found = schemaOf(body, route);
    const stub: StubRequest = {
      method: request.method ?? '',
      path,
      headers: request.headers,
      body,
      route,
      mode: found.mode,
      schema: found.schema,
      text: raw,
    };
    requests.push(stub);

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(payload));
    };
    if (options.key !== undefined && options.key !== null) {
      const bearer = request.headers.authorization === `Bearer ${options.key}`;
      if (!bearer && request.headers['x-api-key'] !== options.key) {
        return send(401, { error: { message: 'invalid key', type: 'authentication_error' } });
      }
    }
    if (route === 'models') {
      const anthropic = request.headers['anthropic-version'] !== undefined;
      return send(
        200,
        anthropic
          ? {
              data: models.map((id) => ({
                type: 'model',
                id,
                display_name: id,
                lifecycle: 'active',
                max_input_tokens: 200000,
                max_tokens: 8192,
              })),
              has_more: false,
              first_id: models[0],
              last_id: models.at(-1),
            }
          : {
              object: 'list',
              data: models.map((id) => ({ id, object: 'model', created: 1, owned_by: 'stub' })),
            },
      );
    }
    if (route === 'other') return send(404, { error: 'not found' });

    const rule = [...rules]
      .reverse()
      .find((candidate) =>
        candidate.when === undefined
          ? true
          : typeof candidate.when === 'string'
            ? stub.text.includes(candidate.when)
            : candidate.when(stub),
      );
    let reply: StubReply = { kind: 'ok' };
    if (rule !== undefined) {
      const list = Array.isArray(rule.replies) ? rule.replies : [rule.replies as StubReply];
      const n = counts.get(rule) ?? 0;
      counts.set(rule, n + 1);
      reply = list[Math.min(n, list.length - 1)] as StubReply;
    }
    await respond(stub, reply, send, response);
  }

  async function respond(
    stub: StubRequest,
    reply: StubReply,
    send: (status: number, payload: unknown, headers?: Record<string, string>) => void,
    response: ServerResponse,
  ): Promise<void> {
    switch (reply.kind) {
      case 'hang':
        return;
      case 'delay':
        await new Promise((resolve) => setTimeout(resolve, reply.ms));
        if (response.destroyed) return;
        return respond(stub, reply.reply, send, response);
      case 'status':
        return send(
          reply.status,
          reply.body ?? { error: { message: `stub ${reply.status}` } },
          reply.headers,
        );
      case 'prose':
        return send(200, wrap(stub, { text: 'I would say the change looks fine.' }));
      case 'length':
        return send(200, wrap(stub, { text: '{"findings":[{"file":"src/a', finish: 'length' }));
      case 'invalid':
        return send(200, wrap(stub, { value: { stub_invalid: true } }));
      case 'ok': {
        // A request that asks for no structure (a key check) gets a plain word, not `null`.
        if (stub.mode === 'none' && reply.value === undefined)
          return send(200, wrap(stub, { text: 'OK' }));
        const value =
          typeof reply.value === 'function'
            ? reply.value(stub)
            : (reply.value ?? generateValue(stub.schema));
        return send(200, wrap(stub, { value }));
      }
    }
  }

  server.on('clientError', () => {});
  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve),
  );
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${options.host ?? '127.0.0.1'}:${port}`,
    port,
    requests,
    script: (rule) => {
      rules.push(rule);
    },
    clear: () => {
      requests.length = 0;
      rules.length = 0;
      counts.clear();
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The reply body in the wire format and the mode the request used. */
function wrap(
  stub: StubRequest,
  answer: { value?: unknown; text?: string; finish?: 'length' },
): unknown {
  const text = answer.text ?? JSON.stringify(answer.value);
  const inputTokens = Math.ceil(stub.text.length / 4);
  const outputTokens = Math.max(8, Math.ceil(text.length / 4));
  const tool = stub.mode === 'tool' && answer.text === undefined;
  if (stub.route === 'messages') {
    return {
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model: String(stub.body['model'] ?? 'stub'),
      content: tool
        ? [{ type: 'tool_use', id: 'toolu_stub', name: toolName(stub), input: answer.value }]
        : [{ type: 'text', text }],
      stop_reason: answer.finish === 'length' ? 'max_tokens' : tool ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    };
  }
  return {
    id: 'chatcmpl-stub',
    object: 'chat.completion',
    created: 1,
    model: String(stub.body['model'] ?? 'stub'),
    choices: [
      {
        index: 0,
        message: tool
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_stub',
                  type: 'function',
                  function: { name: toolName(stub), arguments: JSON.stringify(answer.value) },
                },
              ],
            }
          : { role: 'assistant', content: text },
        finish_reason: answer.finish === 'length' ? 'length' : tool ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

function toolName(stub: StubRequest): string {
  const first = (
    stub.body['tools'] as { name?: string; function?: { name?: string } }[] | undefined
  )?.[0];
  return first?.function?.name ?? first?.name ?? 'json';
}
