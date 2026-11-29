// WP 1-16b: the owner claim, sign-in, sessions, and CSRF through the real `app` role against
// PostgreSQL 17. GitHub is a fake transport that checks the PKCE verifier against the challenge.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { MasterKey } from '@jury-forge/crypto';
import { REQUIRED_EVENTS, REQUIRED_PERMISSIONS } from '@jury-forge/domain';
import { migrate } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { request } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp } from './app.ts';
import type { RoleEnv } from './env.ts';
import type { GithubResponse, GithubTransport } from './github-client.ts';
import { createLogger } from './logger.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;

async function migratedDatabase(name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  await migrate({ databaseUrl: url.toString() });
  return url.toString();
}

async function query<T>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows as T[];
  } finally {
    await client.end();
  }
}

const ORIGIN = 'https://jury.example.com';
const HOST = 'jury.example.com';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const CLIENT_SECRET = `cs_${randomBytes(12).toString('hex')}`;
const APP = {
  id: 9001,
  slug: 'jury-forge-test',
  client_id: 'Iv23.claim',
  html_url: 'https://github.com/apps/jury-forge-test',
  owner: { login: 'Acme', type: 'Organization' },
  permissions: { ...REQUIRED_PERMISSIONS },
  events: [...REQUIRED_EVENTS],
};

/** The fake GitHub: who signs in, which installations they see, and the PKCE check. */
class FakeGithub {
  user: { id: number; login: string; name: string | null; avatar_url: string | null } = {
    id: 583231,
    login: 'octocat',
    name: 'The Octocat',
    avatar_url: null,
  };
  installations = [{ id: 11, app_id: 9001, account: { login: 'Acme' } }];
  challenges = new Map<string, string>(); // code -> code_challenge
  exchanged: Record<string, string>[] = [];
  transport: GithubTransport = async (input): Promise<GithubResponse> => {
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
    if (input.url.startsWith('https://api.github.com/user/installations')) {
      return { status: 200, body: { total_count: 1, installations: this.installations } };
    }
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

/** A response read whole. `fetch` cannot send a `Host` header, so the main server is called with
 * undici's `request`, which can: the main server pins `Host` to the stored origin. */
interface Reply {
  status: number;
  location: string | undefined;
  setCookies: string[];
  body: string;
  json(): unknown;
}

async function call(
  url: string,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  const response = await request(url, {
    method: init.method ?? 'GET',
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const body = await response.body.text();
  const raw = response.headers['set-cookie'];
  const location = response.headers['location'];
  return {
    status: response.statusCode,
    location: typeof location === 'string' ? location : undefined,
    setCookies: raw === undefined ? [] : Array.isArray(raw) ? raw : [raw],
    body,
    json: () => JSON.parse(body),
  };
}

function cookieFrom(response: Reply, name: string): string | undefined {
  const line = response.setCookies.find((value) => value.startsWith(`${name}=`));
  return line?.split(';')[0]?.slice(name.length + 1);
}

describe.runIf(runtime)('owner claim and sign-in through the app role (WP 1-16b)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('claims after OAuth and confirmation, then signs in only the owner, then signs out', async () => {
    const url = await migratedDatabase('wp116b_claim');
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
      masterKey: MasterKey.fromBase64(randomBytes(32).toString('base64')),
      logLevel: 'trace',
      setupBind: { host: '127.0.0.1', port: 0, loopback: true },
      publicUrl: null,
    };
    const app = await startApp({
      env,
      logger: createLogger('trace', 'app', sink),
      appHost: '127.0.0.1',
      appPort: 0,
      tlsProbe: async () => ({ issued: true, issuer: 'Test CA', validTo: 'Jan 1 2100' }),
      dns: { resolve4: async () => ['93.184.215.14'], resolve6: async () => [] },
      github: github.transport,
    });
    const token = /"setup_token":"(jfs_[^"]+)"/.exec(lines.join(''))?.[1] as string;
    const setup = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${app.setupPort}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const main = (
      path: string,
      init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string } = {},
    ) =>
      call(`http://127.0.0.1:${app.appPort}${path}`, {
        ...init,
        headers: { host: HOST, ...(init.headers ?? {}) },
      });
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const formHeaders = (cookie: string | undefined, origin = ORIGIN) => ({
      'content-type': 'application/x-www-form-urlencoded',
      origin,
      ...(cookie === undefined ? {} : { cookie }),
    });

    try {
      expect((await setup('/setup/api/origin', { token, origin: ORIGIN })).status).toBe(200);
      const early = await setup('/setup/api/claim', { token });
      expect(early.status).toBe(409);
      expect(await early.json()).toMatchObject({ code: 'setup_step_out_of_order' });
      const entered = await setup('/setup/api/github/app', {
        token,
        app_id: 9001,
        client_id: 'Iv23.claim',
        client_secret: CLIENT_SECRET,
        webhook_secret: 'w'.repeat(32),
        private_key: PEM,
      });
      expect(entered.status).toBe(200);

      // Before the claim, sign-in is out of order.
      expect((await main('/api/auth/github')).status).toBe(409);

      // 1. No installation visible: refused, with the install link.
      github.installations = [];
      let started = (await (await setup('/setup/api/claim', { token })).json()) as {
        authorize_url: string;
      };
      const authorize = new URL(started.authorize_url);
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
        client_id: 'Iv23.claim',
        redirect_uri: `${ORIGIN}/api/auth/github/callback`,
        code_challenge_method: 'S256',
      });
      let round = github.authorize(started.authorize_url);
      const none = await main(`/api/auth/github/callback?code=${round.code}&state=${round.state}`);
      expect(none.status).toBe(403);
      expect(none.json()).toMatchObject({
        code: 'no_installation',
        install_url: `${APP.html_url}/installations/new`,
      });

      // 2. A wrong PKCE verifier (a code from another round) fails the exchange.
      github.installations = [{ id: 11, app_id: 9001, account: { login: 'Acme' } }];
      started = (await (await setup('/setup/api/claim', { token })).json()) as typeof started;
      round = github.authorize(started.authorize_url);
      github.challenges.set(round.code, 'not-the-challenge');
      const badPkce = await main(
        `/api/auth/github/callback?code=${round.code}&state=${round.state}`,
      );
      expect(badPkce.json()).toMatchObject({ code: 'oauth_code_invalid' });

      // 3. The real round: the callback shows who will be owner and sets the claim cookie.
      started = (await (await setup('/setup/api/claim', { token })).json()) as typeof started;
      round = github.authorize(started.authorize_url);
      const callback = await main(
        `/api/auth/github/callback?code=${round.code}&state=${round.state}`,
      );
      expect(callback.status).toBe(200);
      const shown = callback.json() as { csrf: string; installations: string[] };
      expect(shown).toMatchObject({
        claimant: { login: 'octocat', name: 'The Octocat' },
        installations: ['Acme'],
      });
      const claimSetCookie = callback.setCookies.join('\n');
      expect(claimSetCookie).toMatch(
        /^__Host-jf_claim=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
      );
      const nonce = cookieFrom(callback, '__Host-jf_claim') as string;
      // Nothing is written before the confirmation.
      expect(await query(url, 'select 1 from users')).toEqual([]);
      // The same state again is refused.
      const replay = await main(
        `/api/auth/github/callback?code=${round.code}&state=${round.state}`,
      );
      expect(replay.json()).toMatchObject({ code: 'oauth_state_invalid' });

      // CSRF: wrong Origin, no Origin, no cookie, wrong token. None of them uses the confirmation.
      const confirm = (cookie: string | undefined, csrf: string, origin?: string) =>
        main('/api/auth/github/claim', {
          method: 'POST',
          headers:
            origin === undefined
              ? {
                  'content-type': 'application/x-www-form-urlencoded',
                  ...(cookie ? { cookie } : {}),
                }
              : formHeaders(cookie, origin),
          body: form({ csrf }),
        });
      const cookie = `__Host-jf_claim=${nonce}`;
      expect((await confirm(cookie, shown.csrf, 'https://evil.example.com')).status).toBe(403);
      expect((await confirm(cookie, shown.csrf)).status).toBe(403);
      expect((await confirm(undefined, shown.csrf, ORIGIN)).json()).toMatchObject({
        code: 'claim_expired',
      });
      expect((await confirm(cookie, 'x'.repeat(43), ORIGIN)).json()).toMatchObject({
        code: 'csrf_failed',
      });

      const claimed = await confirm(cookie, shown.csrf, ORIGIN);
      expect(claimed.status).toBe(303);
      expect(claimed.location).toBe('/');
      const sessionLine = claimed.setCookies.find((v) => v.startsWith('__Host-jf_session='));
      expect(sessionLine).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800$/);
      expect(claimed.setCookies).toContain(
        '__Host-jf_claim=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
      );
      const session = cookieFrom(claimed, '__Host-jf_session') as string;
      const sessionCookie = `__Host-jf_session=${session}`;

      const me = await main('/api/auth/session', { headers: { cookie: sessionCookie } });
      expect(me.json()).toEqual({
        user: { login: 'octocat', name: 'The Octocat', avatar_url: null, github_id: 583231 },
      });
      expect((await main('/api/auth/session')).status).toBe(401);
      const home = await main('/', { headers: { cookie: sessionCookie, accept: 'text/html' } });
      expect(home.body).toContain('Signed in as <strong>@octocat</strong>');
      expect((await confirm(cookie, shown.csrf, ORIGIN)).status).toBe(400);

      // The token is closed, setup moved on, and the org took the App owner's name.
      const closed = await setup('/setup/api/token', { token });
      expect(await closed.json()).toMatchObject({ code: 'instance_claimed' });
      const state = (await (
        await fetch(`http://127.0.0.1:${app.setupPort}/setup/api/state`)
      ).json()) as Record<string, unknown>;
      expect(state).toMatchObject({ state: 'claimed', next_step: 'provider' });
      expect(await query(url, 'select slug, name from orgs')).toEqual([
        { slug: 'acme', name: 'Acme' },
      ]);

      // Sign-in: the owner gets a session; anyone else is refused and audited.
      const signInAs = async () => {
        const start = await main('/api/auth/github');
        expect(start.status).toBe(302);
        const r = github.authorize(start.location as string);
        return main(`/api/auth/github/callback?code=${r.code}&state=${r.state}`);
      };
      const ownerIn = await signInAs();
      expect(ownerIn.status).toBe(303);
      expect(cookieFrom(ownerIn, '__Host-jf_session')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      github.user = { id: 1, login: 'mallory', name: null, avatar_url: null };
      const stranger = await signInAs();
      expect(stranger.status).toBe(403);
      expect(stranger.json()).toMatchObject({ code: 'not_owner' });

      // Sign out needs the Origin and the session's CSRF token.
      const csrf = /name="csrf" value="([^"]+)"/.exec(
        (await main('/', { headers: { cookie: sessionCookie } })).body,
      )?.[1] as string;
      const noCsrf = await main('/api/auth/logout', {
        method: 'POST',
        headers: formHeaders(sessionCookie),
        body: form({}),
      });
      expect(noCsrf.status).toBe(403);
      const out = await main('/api/auth/logout', {
        method: 'POST',
        headers: formHeaders(sessionCookie),
        body: form({ csrf }),
      });
      expect(out.status).toBe(303);
      expect((await main('/api/auth/session', { headers: { cookie: sessionCookie } })).status).toBe(
        401,
      );

      // The audit log has the claim, the refusals, and the sign-ins; no secret anywhere.
      const actions = (
        await query<{ action: string }>(url, 'select action from audit_events order by at, action')
      ).map((row) => row.action);
      for (const action of [
        'owner_claimed',
        'auth.signed_in',
        'auth.login_refused',
        'auth.signed_out',
        'setup.state_changed',
      ]) {
        expect(actions).toContain(action);
      }
      const [audit] = await query<{ text: string }>(
        url,
        `select string_agg(row_to_json(a)::text, '\n') as text from audit_events a`,
      );
      const log = lines.join('');
      for (const secret of [CLIENT_SECRET, 'ghu_', session, nonce, round.code]) {
        expect(log, secret).not.toContain(secret);
        expect(audit?.text, secret).not.toContain(secret);
      }
      // The PKCE verifier went to GitHub with every exchange.
      expect(
        github.exchanged.every((body) => /^[A-Za-z0-9_-]{43}$/.test(body['code_verifier'] ?? '')),
      ).toBe(true);
    } finally {
      await app.stop();
    }
  });
});
