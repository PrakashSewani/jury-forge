// Shared by the provider API tests and the probe tests (WP 1-19-2, WP 1-19a-2): a scripted
// OpenAI-style provider on loopback, a signed-in client of the owner API, and a booted `app` role
// over a migrated database. Test code only.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createStore, readOwner, type Store, signIn, stampReauth } from '@jury-forge/store';
import pg from 'pg';
import { expect } from 'vitest';
import { csrfFor, sha256 } from './auth-service.ts';
import { type Booted, boot, call, claim, HOST, ORIGIN, type Reply } from './github.fixture.ts';

export const SESSION = '__Host-jf_session';
export const GOOD = 'sk-good-0123456789abcdefSECRET';
export const OTHER = 'sk-other-9876543210fedcbaSECRET';

/** A scripted OpenAI-style provider on loopback. */
export class FakeProvider {
  server!: Server;
  port = 0;
  models = ['m1', 'm2'];
  goodKey = GOOD;
  /** `/models` answers any key, as CommandCode's does. */
  publicModels = false;
  modelsStatus = 200;
  seen: { method: string; url: string; auth: string | undefined }[] = [];
  /** The JSON bodies of the chat completions that were authorised. */
  completions: Record<string, unknown>[] = [];
  /** How a probe request is answered, by the mode it asks for: valid, invalid, or an HTTP status. */
  probe: Partial<Record<'tool' | 'schema' | 'prompt', 'ok' | 'invalid' | number>> = {};

  /** A chat completion: the probe's mode is read from what the request asks for. */
  chatReply(body: Record<string, unknown>): { status: number; body: unknown } {
    const text = JSON.stringify(body);
    const isProbe = text.includes('untrusted-diff');
    const usage = { prompt_tokens: 300, completion_tokens: 50, total_tokens: 350 };
    const completion = (message: Record<string, unknown>, finish = 'stop') => ({
      status: 200,
      body: {
        id: 'x',
        object: 'chat.completion',
        created: 1,
        model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
        usage,
      },
    });
    if (!isProbe) return completion({ content: 'OK' });
    const mode =
      body['tools'] !== undefined
        ? 'tool'
        : (body['response_format'] as { type?: string } | undefined)?.type === 'json_schema'
          ? 'schema'
          : 'prompt';
    const behaviour = this.probe[mode] ?? 'ok';
    if (typeof behaviour === 'number') return { status: behaviour, body: { error: 'no' } };
    const valid = {
      findings: text.includes('README.md')
        ? []
        : text.includes('orders.ts')
          ? [
              {
                file: 'src/orders.ts',
                start_line: 11,
                end_line: 11,
                severity: 'high',
                category: 'security',
                title: 't',
                evidence_quote: 'q',
                explanation: 'e',
                confidence: 0.9,
                suggestion: null,
              },
            ]
          : [],
      summary: 'ok',
    };
    const value = behaviour === 'invalid' ? { findings: [{ nope: 1 }], summary: 's' } : valid;
    if (mode === 'tool') {
      return completion(
        {
          content: null,
          tool_calls: [
            {
              id: 'c',
              type: 'function',
              function: { name: 'json', arguments: JSON.stringify(value) },
            },
          ],
        },
        'tool_calls',
      );
    }
    return completion({ content: JSON.stringify(value) });
  }

  async start(): Promise<void> {
    this.server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const auth = request.headers.authorization;
      this.seen.push({ method: request.method ?? '', url: request.url ?? '', auth });
      const good = auth === `Bearer ${this.goodKey}`;
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (request.url !== '/v1/chat/completions') request.resume();
      if (request.url === '/v1/models') {
        if (this.modelsStatus !== 200) return send(this.modelsStatus, { error: 'boom' });
        if (!good && !this.publicModels) return send(401, { error: 'bad key' });
        return send(200, { object: 'list', data: this.models.map((id) => ({ id })) });
      }
      if (request.url === '/v1/chat/completions') {
        if (!good) return send(401, { error: 'bad key' });
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          this.completions.push(body);
          const reply = this.chatReply(body);
          send(reply.status, reply.body);
        });
        return;
      }
      return send(404, {});
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
}

/** One signed-in client of the provider API. */
export class Api {
  readonly booted: Booted;
  readonly cookie: string;
  readonly csrf: string;
  constructor(booted: Booted, token: string) {
    this.booted = booted;
    this.cookie = `${SESSION}=${token}`;
    this.csrf = csrfFor(token);
  }

  send(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
    options: { csrf?: 'body' | 'header' | 'none' | string; origin?: string | null } = {},
  ): Promise<Reply> {
    const mode = options.csrf ?? 'body';
    const token = mode === 'body' || mode === 'header' ? this.csrf : mode === 'none' ? null : mode;
    const headers: Record<string, string> = { host: HOST, cookie: this.cookie };
    if (method !== 'GET') {
      if (options.origin !== null) headers['origin'] = options.origin ?? ORIGIN;
      if (token !== null && mode !== 'header') headers['x-csrf-token'] = '';
      delete headers['x-csrf-token'];
      if (token !== null && mode === 'header') headers['x-csrf-token'] = token;
    }
    const payload =
      method === 'GET'
        ? undefined
        : { ...(body ?? {}), ...(token !== null && mode !== 'header' ? { csrf: token } : {}) };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    return call(`http://127.0.0.1:${this.booted.app.appPort}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  }

  get(path: string) {
    return this.send('GET', path);
  }
  post(path: string, body?: Record<string, unknown>, options?: Parameters<Api['send']>[3]) {
    return this.send('POST', path, body, options);
  }
  put(path: string, body: Record<string, unknown>, options?: Parameters<Api['send']>[3]) {
    return this.send('PUT', path, body, options);
  }
  patch(path: string, body: Record<string, unknown>, options?: Parameters<Api['send']>[3]) {
    return this.send('PATCH', path, body, options);
  }
  delete(path: string, options?: Parameters<Api['send']>[3]) {
    return this.send('DELETE', path, undefined, options);
  }
}

export interface Setup {
  booted: Booted;
  store: Store;
  url: string;
  owner: Api;
  /** A session that has not re-authenticated. */
  stale: Api;
  stranger: Api;
  provider: FakeProvider;
}

export async function sessionFor(
  booted: Booted,
  store: Store,
  who: { githubId: number; login: string },
  stamped: boolean,
): Promise<Api> {
  const token = randomBytes(32).toString('base64url');
  const { sessionId, userId } = (await signIn(store, {
    claimant: { ...who, name: null, avatarUrl: null },
    sessionHash: sha256(token),
  })) as { sessionId: string; userId: string };
  if (stamped) expect(await stampReauth(store, { sessionId, userId })).toBe(true);
  return new Api(booted, token);
}

export async function setup(url: string, app: Parameters<typeof boot>[1] = {}): Promise<Setup> {
  const provider = new FakeProvider();
  await provider.start();
  const booted = await boot(url, { ...app, app: { providerBurst: 1000, ...(app.app ?? {}) } });
  await claim(booted);
  const store = createStore({ databaseUrl: url, maxConnections: 4 });
  const owner = (await readOwner(store)) as NonNullable<Awaited<ReturnType<typeof readOwner>>>;
  const who = { githubId: owner.githubId, login: owner.login };
  return {
    booted,
    store,
    url,
    provider,
    owner: await sessionFor(booted, store, who, true),
    stale: await sessionFor(booted, store, who, false),
    stranger: await sessionFor(booted, store, { githubId: 424242, login: 'stranger' }, true),
  };
}

export async function teardown(s: Setup): Promise<void> {
  s.provider.stop();
  await s.booted.app.stop();
  await s.store.destroy();
}

export async function rows<T>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows as T[];
  } finally {
    await client.end();
  }
}

export const addBody = (s: Setup, over: Record<string, unknown> = {}) => ({
  kind: 'local',
  name: 'ollama',
  base_url: s.provider.url,
  api_key: GOOD,
  ...over,
});
