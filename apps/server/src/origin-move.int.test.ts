// WP 1-16d through the real `app` role against PostgreSQL 17: re-authentication, the owner's origin
// move (ADR-0039), and what follows it. GitHub is the fixture's fake; the master key, sealing, the
// store, and the routes are real.

import { randomBytes } from 'node:crypto';
import {
  createStore,
  migrate,
  readOriginSetting,
  readOwner,
  signIn,
  stampReauth,
  writeOriginSetting,
} from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfFor, sha256 } from './auth-service.ts';
import {
  type Booted,
  boot,
  call,
  claim,
  cookieFrom,
  form,
  HOST,
  ORIGIN,
  type Reply,
  signed,
  WEBHOOK_SECRET,
} from './github.fixture.ts';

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

const SESSION = '__Host-jf_session';
const PAYLOAD = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 });
const NEW_HOST = 'review.example.org';
const NEW_ORIGIN = `https://${NEW_HOST}`;

/** An owner on one host: the main server pins `Host`, so every call names it. */
class OwnerAt {
  readonly booted: Booted;
  readonly host: string;
  cookie: string;
  csrf: string;
  constructor(booted: Booted, host: string, cookie: string, csrf: string) {
    this.booted = booted;
    this.host = host;
    this.cookie = cookie;
    this.csrf = csrf;
  }

  get origin(): string {
    return `https://${this.host}`;
  }

  get(path: string, extra: Record<string, string> = {}): Promise<Reply> {
    return call(`http://127.0.0.1:${this.booted.app.appPort}${path}`, {
      headers: { host: this.host, cookie: this.cookie, ...extra },
    });
  }

  post(path: string, fields: Record<string, string>, extra: Record<string, string> = {}) {
    return call(`http://127.0.0.1:${this.booted.app.appPort}${path}`, {
      method: 'POST',
      headers: {
        host: this.host,
        cookie: this.cookie,
        origin: this.origin,
        'content-type': 'application/x-www-form-urlencoded',
        ...extra,
      },
      body: form(fields),
    });
  }

  /** The re-authentication round trip: start, GitHub, callback. */
  async reauth(): Promise<Reply> {
    const started = await this.post('/api/auth/reauth', { csrf: this.csrf });
    expect(started.status).toBe(200);
    const { authorize_url: authorizeUrl } = started.json() as { authorize_url: string };
    expect(new URL(authorizeUrl).searchParams.get('redirect_uri')).toBe(
      `${this.origin}/api/auth/github/callback`,
    );
    const round = this.booted.github.authorize(authorizeUrl);
    return this.get(`/api/auth/github/callback?code=${round.code}&state=${round.state}`);
  }

  move(origin: string, extra: Record<string, string> = {}): Promise<Reply> {
    return this.post('/api/setup/origin/move', { csrf: this.csrf, origin, ...extra });
  }
}

/** Signs in on a host the way a browser would after the callback URL is on GitHub. */
async function signInAt(booted: Booted, host: string): Promise<OwnerAt> {
  const start = await call(`http://127.0.0.1:${booted.app.appPort}/api/auth/github`, {
    headers: { host },
  });
  expect(start.status).toBe(302);
  const authorizeUrl = start.location as string;
  expect(new URL(authorizeUrl).searchParams.get('redirect_uri')).toBe(
    `https://${host}/api/auth/github/callback`,
  );
  const round = booted.github.authorize(authorizeUrl);
  const back = await call(
    `http://127.0.0.1:${booted.app.appPort}/api/auth/github/callback?code=${round.code}&state=${round.state}`,
    { headers: { host } },
  );
  expect(back.status).toBe(303);
  const cookie = `${SESSION}=${cookieFrom(back, SESSION) as string}`;
  const home = await call(`http://127.0.0.1:${booted.app.appPort}/`, {
    headers: { host, cookie },
  });
  const csrf = /name="csrf" value="([^"]+)"/.exec(home.body)?.[1] as string;
  return new OwnerAt(booted, host, cookie, csrf);
}

/**
 * A session for the owner on a host, made in the store: no OAuth round trip, so it does not count
 * against the sign-in rate limit. `stamped` also marks it as just re-authenticated.
 */
async function sessionOn(
  booted: Booted,
  store: ReturnType<typeof createStore>,
  host: string,
  options: { stamped: boolean },
): Promise<OwnerAt> {
  const owner = (await readOwner(store)) as NonNullable<Awaited<ReturnType<typeof readOwner>>>;
  const token = randomBytes(32).toString('base64url');
  const { sessionId } = await signIn(store, {
    claimant: {
      githubId: owner.githubId,
      login: owner.login,
      name: owner.name,
      avatarUrl: owner.avatarUrl,
    },
    sessionHash: sha256(token),
  });
  if (options.stamped) {
    expect(await stampReauth(store, { sessionId, userId: owner.userId })).toBe(true);
  }
  return new OwnerAt(booted, host, `${SESSION}=${token}`, csrfFor(token));
}

async function setupState(booted: Booted): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${booted.app.setupPort}/setup/api/state`);
  return (await response.json()) as Record<string, unknown>;
}

/** The claimed owner, an installation chosen, and a verified webhook delivery on the origin. */
async function readyOwner(booted: Booted): Promise<OwnerAt> {
  const { cookie, csrf } = await claim(booted);
  const owner = new OwnerAt(booted, HOST, cookie, csrf);
  expect(
    (await owner.post('/api/setup/installation', { csrf, installation_id: '11' })).status,
  ).toBe(200);
  const delivered = await call(`http://127.0.0.1:${booted.app.appPort}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      host: HOST,
      'content-type': 'application/json',
      'x-github-delivery': 'd-old',
      'x-github-event': 'installation',
      'x-hub-signature-256': signed(PAYLOAD),
    },
    body: PAYLOAD,
  });
  expect(delivered.status).toBe(202);
  return owner;
}

describe.runIf(runtime)('moving the origin after the App exists (WP 1-16d)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('re-authenticates, moves the webhook by API, ends the sessions, and is confirmed by sign-in on the new origin', async () => {
    const url = await migratedDatabase('wp116d_move');
    const booted = await boot(url);
    const { github, lines } = booted;
    try {
      const owner = await readyOwner(booted);
      expect((await setupState(booted))['next_step']).toBe('provider');

      // The move needs the owner, the exact Origin, the CSRF token, and a fresh re-authentication.
      const noSession = await call(`http://127.0.0.1:${booted.app.appPort}/api/setup/origin/move`, {
        method: 'POST',
        headers: {
          host: HOST,
          origin: ORIGIN,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form({ origin: NEW_ORIGIN }),
      });
      expect(noSession.status).toBe(401);
      expect((await owner.move(NEW_ORIGIN, { csrf: 'wrong' })).status).toBe(403);
      expect(
        (
          await owner.post(
            '/api/setup/origin/move',
            { csrf: owner.csrf, origin: NEW_ORIGIN },
            {
              origin: 'https://evil.example.net',
            },
          )
        ).status,
      ).toBe(403);
      const stale = await owner.move(NEW_ORIGIN);
      expect(stale.status).toBe(403);
      expect((stale.json() as { code: string }).code).toBe('reauth_required');
      expect(github.hookPatches).toEqual([]);

      // Another GitHub account cannot confirm the owner, and stamps nothing.
      const mallory = { id: 1, login: 'mallory', name: null, avatar_url: null };
      const owners = github.user;
      github.user = mallory;
      expect((await owner.reauth()).status).toBe(403);
      github.user = owners;
      expect((await owner.move(NEW_ORIGIN)).status).toBe(403);

      // The owner confirms with GitHub: the session is stamped, and no new session starts.
      const confirmed = await owner.reauth();
      expect(confirmed.status).toBe(303);
      expect(confirmed.location).toBe('/');
      expect(cookieFrom(confirmed, SESSION)).toBeUndefined();
      const home = await owner.get('/');
      expect(home.body).toContain('Confirmed with GitHub until');

      // A stamp older than five minutes no longer counts.
      await query(
        url,
        "update user_sessions set reauthenticated_at = now() - interval '6 minutes'",
      );
      expect(((await owner.move(NEW_ORIGIN)).json() as { code: string }).code).toBe(
        'reauth_required',
      );
      expect((await owner.reauth()).status).toBe(303);

      // Refusals before GitHub is asked.
      const refused = async (origin: string) =>
        (await owner.move(origin)).json() as { code: string };
      expect((await refused('http://review.example.org')).code).toBe('origin_invalid');
      expect((await refused(ORIGIN)).code).toBe('origin_unchanged');
      expect(github.hookPatches).toEqual([]);

      // The move.
      const moved = await owner.move(NEW_ORIGIN);
      expect(moved.status).toBe(200);
      expect(moved.json()).toEqual({
        origin: NEW_ORIGIN,
        previous_origin: ORIGIN,
        tls_mode: 'caddy',
        sessions_ended: 1,
        webhook_url: `${NEW_ORIGIN}/api/webhooks/github`,
        callback_url: `${NEW_ORIGIN}/api/auth/github/callback`,
        github_settings_url: 'https://github.com/organizations/Acme/settings/apps/jury-forge-test',
      });
      expect(moved.setCookies.some((line) => line.startsWith(`${SESSION}=;`))).toBe(true);
      // The webhook URL alone was sent: no secret, and no `insecure_ssl`.
      expect(github.hookPatches).toEqual([{ url: `${NEW_ORIGIN}/api/webhooks/github` }]);
      expect(github.hookConfig.url).toBe(`${NEW_ORIGIN}/api/webhooks/github`);

      // Host pinning follows the new origin, and the old session is gone.
      expect((await owner.get('/')).status).toBe(421);
      const onNew = new OwnerAt(booted, NEW_HOST, owner.cookie, owner.csrf);
      expect((await onNew.get('/api/auth/session')).status).toBe(401);

      // The loopback state shows what to paste; the webhook must be proved on the new origin.
      const state = await setupState(booted);
      expect(state).toMatchObject({
        origin: { url: NEW_ORIGIN },
        next_step: 'webhook',
        origin_move: {
          origin: NEW_ORIGIN,
          callback_url: `${NEW_ORIGIN}/api/auth/github/callback`,
          webhook_url: `${NEW_ORIGIN}/api/webhooks/github`,
          github_settings_url:
            'https://github.com/organizations/Acme/settings/apps/jury-forge-test',
        },
      });

      // Signing in on the new origin (GitHub has the callback URL now) confirms the paste.
      const signedIn = await signInAt(booted, NEW_HOST);
      expect((await signedIn.get('/api/auth/session')).status).toBe(200);
      expect((await setupState(booted))['origin_move']).toBeNull();

      // The webhook self-test is keyed to the host: a delivery on the new origin passes it.
      const delivered = await call(`http://127.0.0.1:${booted.app.appPort}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          host: NEW_HOST,
          'content-type': 'application/json',
          'x-github-delivery': 'd-new',
          'x-github-event': 'ping',
          'x-hub-signature-256': signed(PAYLOAD),
        },
        body: PAYLOAD,
      });
      expect(delivered.status).toBe(202);
      expect((await setupState(booted))['next_step']).toBe('provider');

      // The audit has the move, the hook update, the revocation, and the first sign-in.
      const audit = await query<{
        action: string;
        actor_type: string;
        before: unknown;
        after: unknown;
      }>(
        url,
        `select action, actor_type, before, after from audit_events
         where action in ('origin.changed', 'github_app.hook_url_changed', 'auth.sessions_revoked',
                          'auth.reauthenticated', 'auth.reauth_refused')
         order by at, action`,
      );
      const by = (action: string) => audit.filter((row) => row.action === action);
      expect(by('origin.changed')).toHaveLength(1);
      expect(by('origin.changed')[0]).toMatchObject({
        actor_type: 'user',
        before: { url: ORIGIN },
        after: { url: NEW_ORIGIN },
      });
      expect(by('github_app.hook_url_changed')[0]).toMatchObject({
        before: { url: `${ORIGIN}/api/webhooks/github` },
        after: { url: `${NEW_ORIGIN}/api/webhooks/github` },
      });
      expect(by('auth.sessions_revoked')[0]?.after).toEqual({ count: 1, reason: 'origin_changed' });
      expect(by('auth.reauth_refused')).toHaveLength(1);
      expect(by('auth.reauthenticated')).toHaveLength(2);

      // No secret in the audit or the logs.
      const everything = JSON.stringify(
        await query(url, 'select action, actor_id, before, after from audit_events'),
      );
      const logs = lines.join('');
      for (const secret of [WEBHOOK_SECRET, owner.cookie.split('=')[1] as string]) {
        expect(everything).not.toContain(secret);
        expect(logs).not.toContain(secret);
      }
      // The setup token is logged once at boot by design; it is never in the audit.
      expect(everything).not.toContain(booted.token);
      // The callback's one-time code is never logged (path-only request logs).
      expect(logs).not.toMatch(/code=[0-9a-f]{16}/);
    } finally {
      await booted.app.stop();
    }
  }, 60_000);

  it('stores nothing when GitHub refuses, or does not apply, the webhook update', async () => {
    const url = await migratedDatabase('wp116d_refused');
    const booted = await boot(url);
    const { github } = booted;
    try {
      const owner = await readyOwner(booted);
      expect((await owner.reauth()).status).toBe(303);

      github.failHookPatchesFrom = 1;
      const refused = await owner.move(NEW_ORIGIN);
      expect(refused.status).toBe(502);
      expect((refused.json() as { code: string }).code).toBe('github_refused');

      github.failHookPatchesFrom = null;
      github.hookPatchEchoes = 'https://elsewhere.example.net/api/webhooks/github';
      const ignored = await owner.move(NEW_ORIGIN);
      expect(ignored.status).toBe(502);
      github.hookPatchEchoes = null;

      // The origin, the session, and the audit are as before.
      expect((await owner.get('/api/auth/session')).status).toBe(200);
      expect((await setupState(booted))['origin']).toMatchObject({ url: ORIGIN });
      expect(
        await query(
          url,
          `select action from audit_events
           where action in ('origin.changed', 'github_app.hook_url_changed', 'auth.sessions_revoked')`,
        ),
      ).toEqual([]);
    } finally {
      await booted.app.stop();
    }
  }, 60_000);

  it('puts the webhook URL back when the move fails after GitHub took it, and says so when it cannot', async () => {
    const url = await migratedDatabase('wp116d_restore');
    const booted = await boot(url);
    const { github, lines } = booted;
    const other = createStore({ databaseUrl: url, maxConnections: 2 });
    try {
      const owner = await readyOwner(booted);
      expect((await owner.reauth()).status).toBe(303);

      // Someone else changes the origin setting while GitHub is being asked: the compare-and-set
      // fails after the webhook moved.
      let conflictAt = 1;
      github.onHookPatch = async () => {
        if (github.hookPatches.length !== conflictAt) return;
        const now = await readOriginSetting(other);
        await writeOriginSetting(other, {
          url: ORIGIN,
          tlsMode: now?.tlsMode === 'caddy' ? 'front' : 'caddy',
          expectedVersion: now?.version as number,
          actor: { type: 'system' },
        });
      };
      const conflict = await owner.move(NEW_ORIGIN);
      expect(conflict.status).toBe(409);
      expect((conflict.json() as { code: string }).code).toBe('setup_conflict');
      expect(github.hookPatches.map((patch) => patch['url'])).toEqual([
        `${NEW_ORIGIN}/api/webhooks/github`,
        `${ORIGIN}/api/webhooks/github`,
      ]);
      expect(github.hookConfig.url).toBe(`${ORIGIN}/api/webhooks/github`);
      expect((await owner.get('/api/auth/session')).status).toBe(200);
      const actions = (
        await query<{ action: string }>(
          url,
          "select action from audit_events where action like 'github_app.hook_url_%' order by at, action",
        )
      ).map((row) => row.action);
      expect(actions).toEqual(['github_app.hook_url_changed', 'github_app.hook_url_restored']);

      // When the restore fails too, the owner is told which URL to set, and the log says so.
      const before = github.hookPatches.length;
      conflictAt = before + 1;
      github.failHookPatchesFrom = before + 2;
      const stuck = await owner.move(NEW_ORIGIN);
      expect(stuck.status).toBe(502);
      expect(stuck.json()).toMatchObject({
        code: 'hook_out_of_sync',
        webhook_url: `${ORIGIN}/api/webhooks/github`,
      });
      expect(lines.join('')).toContain('hook_out_of_sync');
    } finally {
      await other.destroy();
      await booted.app.stop();
    }
  }, 60_000);

  it('stamps only the session that asked: a stolen-cookie link followed by the owner does nothing', async () => {
    const url = await migratedDatabase('wp116d_bound');
    const booted = await boot(url);
    const store = createStore({ databaseUrl: url, maxConnections: 2 });
    try {
      const owner = await readyOwner(booted);
      const thief = await sessionOn(booted, store, HOST, { stamped: false });
      const callbackUrl = (round: { code: string; state: string }) =>
        `http://127.0.0.1:${booted.app.appPort}/api/auth/github/callback?code=${round.code}&state=${round.state}`;
      const startFor = async (asker: OwnerAt) => {
        const started = await asker.post('/api/auth/reauth', { csrf: asker.csrf });
        expect(started.status).toBe(200);
        return booted.github.authorize((started.json() as { authorize_url: string }).authorize_url);
      };

      // The thief starts a re-authentication with the stolen cookie and sends the link to the owner,
      // whose browser holds the owner's cookie: GitHub redirects straight back, as the owner.
      const forOwnerToFollow = await startFor(thief);
      const followed = await call(callbackUrl(forOwnerToFollow), {
        headers: { host: HOST, cookie: owner.cookie },
      });
      expect(followed.status).toBe(403);
      expect((followed.json() as { code: string }).code).toBe('reauth_session_mismatch');

      // No cookie at all, and a cookie that is not a session, are refused the same way.
      for (const headers of [{ host: HOST }, { host: HOST, cookie: `${SESSION}=not-a-session` }]) {
        const round = await startFor(thief);
        const refused = await call(callbackUrl(round), { headers });
        expect(refused.status).toBe(403);
        expect((refused.json() as { code: string }).code).toBe('reauth_session_mismatch');
      }

      // Neither session was stamped: the move still needs a re-authentication.
      for (const who of [thief, owner]) {
        expect(((await who.move(NEW_ORIGIN)).json() as { code: string }).code).toBe(
          'reauth_required',
        );
      }
      expect(booted.github.hookPatches).toEqual([]);
      const refusals = await query<{ after: { reason: string } }>(
        url,
        "select after from audit_events where action = 'auth.reauth_refused'",
      );
      expect(refusals).toHaveLength(3);
      expect(refusals.every((row) => row.after.reason === 'session_mismatch')).toBe(true);

      // The session that asked, in the browser that holds it, is stamped.
      const round = await startFor(thief);
      const ok = await call(callbackUrl(round), { headers: { host: HOST, cookie: thief.cookie } });
      expect(ok.status).toBe(303);
      expect(
        await query(url, 'select 1 from user_sessions where reauthenticated_at is not null'),
      ).toHaveLength(1);
    } finally {
      await store.destroy();
      await booted.app.stop();
    }
  }, 60_000);

  it('refuses a name that does not resolve publicly', async () => {
    const url = await migratedDatabase('wp116d_dns');
    const booted = await boot(url, {
      dns: {
        resolve4: async (host) =>
          host === 'internal.example.org' ? ['10.0.0.5'] : ['93.184.215.14'],
        resolve6: async () => [],
      },
    });
    try {
      const owner = await readyOwner(booted);
      expect((await owner.reauth()).status).toBe(303);
      const refused = await owner.move('https://internal.example.org');
      expect(refused.status).toBe(422);
      expect((refused.json() as { code: string }).code).toBe('dns_private');
      expect(booted.github.hookPatches).toEqual([]);
    } finally {
      await booted.app.stop();
    }
  }, 60_000);

  it('allows three moves an hour and refuses the fourth, whatever the host', async () => {
    const url = await migratedDatabase('wp116d_cap');
    const booted = await boot(url);
    const store = createStore({ databaseUrl: url, maxConnections: 2 });
    try {
      await readyOwner(booted);
      let at = await sessionOn(booted, store, HOST, { stamped: true });
      for (const host of ['b.example.org', 'c.example.org', 'd.example.org']) {
        const moved = await at.move(`https://${host}`);
        expect(moved.status).toBe(200);
        at = await sessionOn(booted, store, host, { stamped: true });
      }
      const patches = booted.github.hookPatches.length;
      const refused = await at.move('https://e.example.org');
      expect(refused.status).toBe(429);
      expect((refused.json() as { code: string }).code).toBe('origin_move_limited');
      expect(Number(refused.retryAfter)).toBeGreaterThan(0);
      // GitHub was not asked, and the session is still good.
      expect(booted.github.hookPatches).toHaveLength(patches);
      expect((await at.get('/api/auth/session')).status).toBe(200);
    } finally {
      await store.destroy();
      await booted.app.stop();
    }
  }, 120_000);
});
