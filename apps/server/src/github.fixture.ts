// Test-only: a fake GitHub for the `app` role's integration tests (WP 1-16b, WP 1-16c), the
// `call` helper that can send `Host` (fetch cannot), and a booted instance claimed by its owner.
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { MasterKey } from '@jury-forge/crypto';
import { REQUIRED_EVENTS, REQUIRED_PERMISSIONS } from '@jury-forge/domain';
import { request } from 'undici';
import { expect } from 'vitest';
import { type RunningApp, type StartAppOptions, startApp } from './app.ts';
import type { DnsLookup } from './dns-check.ts';
import type { RoleEnv } from './env.ts';
import type { GithubResponse, GithubTransport } from './github-client.ts';
import { createLogger } from './logger.ts';
import type { TrustedProxies } from './trusted-proxies.ts';

export const ORIGIN = 'https://jury.example.com';
export const HOST = 'jury.example.com';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PEM = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
export const CLIENT_SECRET = `cs_${randomBytes(12).toString('hex')}`;
export const WEBHOOK_SECRET = `whs_${randomBytes(16).toString('hex')}`;
export const APP = {
  id: 9001,
  slug: 'jury-forge-test',
  client_id: 'Iv23.claim',
  html_url: 'https://github.com/apps/jury-forge-test',
  owner: { login: 'Acme', type: 'Organization' },
  permissions: { ...REQUIRED_PERMISSIONS },
  events: [...REQUIRED_EVENTS],
};

export interface FakeInstallation {
  id: number;
  app_id: number;
  account: { login?: string; type?: string; slug?: string };
  repository_selection: 'all' | 'selected';
  suspended_at: string | null;
}

/** The fake GitHub: who signs in, the App's installations and webhook, and the PKCE check. */
export class FakeGithub {
  user: { id: number; login: string; name: string | null; avatar_url: string | null } = {
    id: 583231,
    login: 'octocat',
    name: 'The Octocat',
    avatar_url: null,
  };
  /** What `GET /user/installations` shows the signed-in user. */
  installations = [{ id: 11, app_id: 9001, account: { login: 'Acme' } }];
  /** What `GET /app/installations` returns (App JWT). */
  appInstallations: FakeInstallation[] = [
    {
      id: 11,
      app_id: 9001,
      account: { login: 'Acme', type: 'Organization' },
      repository_selection: 'all',
      suspended_at: null,
    },
  ];
  deliveries: { id: number; guid: string; event: string; delivered_at: string }[] = [];
  redelivered: number[] = [];
  hookConfig: { url: string | null; insecure_ssl: string | number; content_type: string } = {
    url: `${ORIGIN}/api/webhooks/github`,
    insecure_ssl: '0',
    content_type: 'json',
  };
  /** The JSON bodies of every `PATCH /app/hook/config` (WP 1-16d). */
  hookPatches: Record<string, string>[] = [];
  /** From this patch (1-based) on, GitHub answers 500; null never fails. */
  failHookPatchesFrom: number | null = null;
  /** Answers a patch with this URL instead of the one sent (GitHub "did not apply" it). */
  hookPatchEchoes: string | null = null;
  /** Runs inside a patch, before GitHub answers: to change something at the worst moment. */
  onHookPatch: (() => Promise<void>) | null = null;
  challenges = new Map<string, string>(); // code -> code_challenge
  exchanged: Record<string, string>[] = [];
  /** Every call, by method and path, for checks on what was asked. */
  calls: string[] = [];

  transport: GithubTransport = async (input): Promise<GithubResponse> => {
    const url = new URL(input.url);
    this.calls.push(`${input.method} ${url.pathname}`);
    const appAuth = input.headers['authorization']?.startsWith('Bearer eyJ') === true;
    if (input.url === 'https://api.github.com/app') return { status: 200, body: APP };
    if (input.url === 'https://github.com/login/oauth/access_token') {
      const body = input.json ?? {};
      this.exchanged.push(body);
      const challenge = this.challenges.get(body['code'] ?? '');
      const verified =
        challenge !== undefined &&
        createHash('sha256')
          .update(body['code_verifier'] ?? '')
          .digest('base64url') === challenge;
      if (!verified || body['client_secret'] !== CLIENT_SECRET) {
        return { status: 200, body: { error: 'bad_verification_code' } };
      }
      return { status: 200, body: { access_token: `ghu_${body['code']}` } };
    }
    if (input.url === 'https://api.github.com/user') return { status: 200, body: this.user };
    if (url.pathname === '/user/installations') {
      return { status: 200, body: { total_count: 1, installations: this.installations } };
    }
    if (!appAuth) return { status: 401, body: { message: 'A JSON web token is required' } };
    if (url.pathname === '/app/installations') return { status: 200, body: this.appInstallations };
    const one = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
    if (one !== null) {
      const found = this.appInstallations.find((i) => i.id === Number(one[1]));
      return found === undefined ? { status: 404, body: {} } : { status: 200, body: found };
    }
    if (url.pathname === '/app/hook/deliveries') return { status: 200, body: this.deliveries };
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(url.pathname);
    if (attempt !== null && input.method === 'POST') {
      this.redelivered.push(Number(attempt[1]));
      return { status: 202, body: {} };
    }
    if (url.pathname === '/app/hook/config' && input.method === 'PATCH') {
      this.hookPatches.push(input.json ?? {});
      await this.onHookPatch?.();
      if (
        this.failHookPatchesFrom !== null &&
        this.hookPatches.length >= this.failHookPatchesFrom
      ) {
        return { status: 500, body: { message: 'Server Error' } };
      }
      this.hookConfig = { ...this.hookConfig, url: input.json?.['url'] ?? null };
      return {
        status: 200,
        body:
          this.hookPatchEchoes === null
            ? this.hookConfig
            : { ...this.hookConfig, url: this.hookPatchEchoes },
      };
    }
    if (url.pathname === '/app/hook/config') return { status: 200, body: this.hookConfig };
    return { status: 404, body: {} };
  };

  /** GitHub's authorize page: remember the challenge under a fresh code. */
  authorize(authorizeUrl: string): { code: string; state: string } {
    const url = new URL(authorizeUrl);
    const code = randomBytes(8).toString('hex');
    this.challenges.set(code, url.searchParams.get('code_challenge') as string);
    return { code, state: url.searchParams.get('state') as string };
  }
}

/** A response read whole. */
export interface Reply {
  status: number;
  location: string | undefined;
  /** The `Retry-After` header, when there is one. */
  retryAfter: string | undefined;
  setCookies: string[];
  body: string;
  json(): unknown;
}

export interface CallInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** undici's `request`, which can send `Host`: the main server pins it to the stored origin. */
export async function call(url: string, init: CallInit = {}): Promise<Reply> {
  const response = await request(url, {
    method: init.method ?? 'GET',
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const body = await response.body.text();
  const raw = response.headers['set-cookie'];
  const location = response.headers['location'];
  const retryAfter = response.headers['retry-after'];
  return {
    status: response.statusCode,
    location: typeof location === 'string' ? location : undefined,
    retryAfter: typeof retryAfter === 'string' ? retryAfter : undefined,
    setCookies: raw === undefined ? [] : Array.isArray(raw) ? raw : [raw],
    body,
    json: () => JSON.parse(body),
  };
}

export function cookieFrom(response: Reply, name: string): string | undefined {
  const line = response.setCookies.find((value) => value.startsWith(`${name}=`));
  return line?.split(';')[0]?.slice(name.length + 1);
}

export const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

/** `X-Hub-Signature-256` for a body, under the fixture's webhook secret by default. */
export function signed(body: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export interface Booted {
  app: RunningApp;
  github: FakeGithub;
  lines: string[];
  token: string;
  masterKey: MasterKey;
  /** POST JSON to the loopback setup listener. */
  setup(path: string, body: unknown): Promise<Response>;
  /** Call the main server with the origin's `Host`. */
  main(path: string, init?: CallInit): Promise<Reply>;
}

/** Starts the `app` role on a migrated database. */
export async function boot(
  url: string,
  options: {
    trustedProxies?: TrustedProxies | null;
    dns?: DnsLookup;
    masterKey?: MasterKey;
    /** More `startApp` options, for a test that needs them (the provider network, for one). */
    app?: Partial<StartAppOptions>;
  } = {},
): Promise<Booted> {
  const github = new FakeGithub();
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const env: RoleEnv = {
    databaseUrl: url,
    masterKey: options.masterKey ?? MasterKey.fromBase64(randomBytes(32).toString('base64')),
    logLevel: 'trace',
    setupBind: { host: '127.0.0.1', port: 0, loopback: true },
    publicUrl: null,
    trustedProxies: options.trustedProxies ?? null,
  };
  const app = await startApp({
    env,
    logger: createLogger('trace', 'app', sink),
    appHost: '127.0.0.1',
    appPort: 0,
    tlsProbe: async () => ({ issued: true, issuer: 'Test CA', validTo: 'Jan 1 2100' }),
    dns: options.dns ?? { resolve4: async () => ['93.184.215.14'], resolve6: async () => [] },
    github: github.transport,
    // No web build unless a test brings one: the tests must not depend on whether `apps/web/dist` exists here.
    webRoot: join(tmpdir(), 'jury-forge-no-web-build'),
    ...(options.app ?? {}),
  });
  const token = /"setup_token":"(jfs_[^"]+)"/.exec(lines.join(''))?.[1] as string;
  return {
    app,
    github,
    lines,
    token,
    masterKey: env.masterKey,
    setup: (path, body) =>
      fetch(`http://127.0.0.1:${app.setupPort}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    main: (path, init = {}) =>
      call(`http://127.0.0.1:${app.appPort}${path}`, {
        ...init,
        headers: { host: HOST, ...(init.headers ?? {}) },
      }),
  };
}

/**
 * Origin, App (manual entry), and the owner claim. Returns the session cookie and its CSRF token.
 */
export async function claim(
  booted: Booted,
  options: { tlsFront?: boolean } = {},
): Promise<{ cookie: string; csrf: string; landed: string | undefined }> {
  const { setup, main, github, token } = booted;
  const origin = await setup('/setup/api/origin', {
    token,
    origin: ORIGIN,
    ...(options.tlsFront === true ? { tls_front: true } : {}),
  });
  expect(origin.status).toBe(200);
  const entered = await setup('/setup/api/github/app', {
    token,
    app_id: APP.id,
    client_id: APP.client_id,
    client_secret: CLIENT_SECRET,
    webhook_secret: WEBHOOK_SECRET,
    private_key: PEM,
  });
  expect(entered.status).toBe(200);
  const started = (await (await setup('/setup/api/claim', { token })).json()) as {
    authorize_url: string;
  };
  const round = github.authorize(started.authorize_url);
  const callback = await main(`/api/auth/github/callback?code=${round.code}&state=${round.state}`);
  expect(callback.status).toBe(200);
  const { csrf } = callback.json() as { csrf: string };
  const nonce = cookieFrom(callback, '__Host-jf_claim') as string;
  const claimed = await main('/api/auth/github/claim', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ORIGIN,
      cookie: `__Host-jf_claim=${nonce}`,
    },
    body: form({ csrf }),
  });
  expect(claimed.status).toBe(303);
  const session = cookieFrom(claimed, '__Host-jf_session') as string;
  const cookie = `__Host-jf_session=${session}`;
  const home = await main('/', { headers: { cookie } });
  const sessionCsrf = /name="csrf" value="([^"]+)"/.exec(home.body)?.[1] as string;
  return { cookie, csrf: sessionCsrf, landed: claimed.location };
}
