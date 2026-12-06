import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createEgress } from '@jury-forge/gateway';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  convertManifest,
  createGithubTransport,
  exchangeOAuthCode,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getAppInstallation,
  getAuthenticatedApp,
  getHookConfig,
  getUser,
  listAppInstallations,
  listHookDeliveries,
  listUserInstallations,
  MAX_RESPONSE_BYTES,
  OAuthCodeError,
  redeliverHookDelivery,
} from './github-client.ts';

const APP = {
  id: 77,
  slug: 'jury-forge-x',
  client_id: 'Iv1.x',
  html_url: 'https://github.com/apps/jury-forge-x',
  owner: { login: 'acme', type: 'Organization' },
  permissions: { contents: 'read' },
  events: ['pull_request'],
};

function fake(status: number, body: unknown, calls: unknown[] = []): GithubTransport {
  return async (input) => {
    calls.push(input);
    return { status, body };
  };
}

describe('GitHub setup calls', () => {
  it('converts a manifest code into the App and its credentials', async () => {
    const calls: unknown[] = [];
    const converted = await convertManifest(
      fake(201, { ...APP, client_secret: 'cs', webhook_secret: 'ws', pem: 'PEM' }, calls),
      'abc_123-x',
    );
    expect(converted).toEqual({
      id: 77,
      slug: 'jury-forge-x',
      clientId: 'Iv1.x',
      ownerLogin: 'acme',
      ownerType: 'organization',
      htmlUrl: 'https://github.com/apps/jury-forge-x',
      permissions: { contents: 'read' },
      events: ['pull_request'],
      clientSecret: 'cs',
      webhookSecret: 'ws',
      pem: 'PEM',
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'https://api.github.com/app-manifests/abc_123-x/conversions',
        headers: {},
      },
    ]);
  });

  it('never sends a code that could change the path', async () => {
    const calls: unknown[] = [];
    await expect(convertManifest(fake(201, {}, calls), '../app')).rejects.toBeInstanceOf(
      GithubApiError,
    );
    expect(calls).toEqual([]);
  });

  it('maps a refused code and a malformed answer to GithubApiError', async () => {
    await expect(convertManifest(fake(404, { message: 'Not Found' }), 'abc')).rejects.toMatchObject(
      {
        status: 404,
      },
    );
    await expect(convertManifest(fake(201, { ...APP }), 'abc')).rejects.toMatchObject({
      status: 502,
    });
    await expect(
      convertManifest(fake(201, { ...APP, owner: { login: 'x', type: 'Bot' } }), 'abc'),
    ).rejects.toMatchObject({ status: 502 });
    await expect(convertManifest(fake(201, ['not', 'an', 'object']), 'abc')).rejects.toMatchObject({
      status: 502,
    });
  });

  it('reads the App with the JWT', async () => {
    const calls: unknown[] = [];
    const app = await getAuthenticatedApp(
      fake(200, { ...APP, owner: { login: 'octo', type: 'User' } }, calls),
      'jwt.x.y',
    );
    expect(app).toMatchObject({ id: 77, ownerLogin: 'octo', ownerType: 'user' });
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'https://api.github.com/app',
        headers: { authorization: 'Bearer jwt.x.y' },
      },
    ]);
    await expect(getAuthenticatedApp(fake(401, {}), 'jwt')).rejects.toMatchObject({ status: 401 });
  });
});

describe('GitHub OAuth calls', () => {
  const exchange = {
    clientId: 'Iv23.x',
    clientSecret: 'cs',
    code: 'abc123',
    redirectUri: 'https://jury.example.com/api/auth/github/callback',
    codeVerifier: 'v'.repeat(43),
  };

  it('exchanges the code with the PKCE verifier on github.com', async () => {
    const calls: unknown[] = [];
    expect(await exchangeOAuthCode(fake(200, { access_token: 'ghu_x' }, calls), exchange)).toBe(
      'ghu_x',
    );
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'https://github.com/login/oauth/access_token',
        headers: { accept: 'application/json' },
        json: {
          client_id: 'Iv23.x',
          client_secret: 'cs',
          code: 'abc123',
          redirect_uri: 'https://jury.example.com/api/auth/github/callback',
          code_verifier: 'v'.repeat(43),
        },
      },
    ]);
  });

  it('turns an OAuth error into OAuthCodeError, and refuses a malformed code unsent', async () => {
    await expect(
      exchangeOAuthCode(fake(200, { error: 'bad_verification_code' }), exchange),
    ).rejects.toMatchObject({ name: 'OAuthCodeError', error: 'bad_verification_code' });
    const calls: unknown[] = [];
    await expect(
      exchangeOAuthCode(fake(200, {}, calls), { ...exchange, code: 'a/b' }),
    ).rejects.toBeInstanceOf(OAuthCodeError);
    expect(calls).toEqual([]);
    await expect(exchangeOAuthCode(fake(502, null), exchange)).rejects.toMatchObject({
      status: 502,
    });
  });

  it('reads the user and the installations they can see', async () => {
    expect(
      await getUser(fake(200, { id: 5, login: 'octo', name: null, avatar_url: 'a' }), 't'),
    ).toEqual({ id: 5, login: 'octo', name: null, avatarUrl: 'a' });
    await expect(getUser(fake(200, { login: 'octo' }), 't')).rejects.toMatchObject({ status: 502 });
    await expect(getUser(fake(401, {}), 't')).rejects.toMatchObject({ status: 401 });
    expect(
      await listUserInstallations(
        fake(200, {
          total_count: 2,
          installations: [
            { id: 1, app_id: 9, account: { login: 'acme' } },
            { id: 'x', app_id: 9, account: { login: 'junk' } },
          ],
        }),
        't',
      ),
    ).toEqual([{ id: 1, appId: 9, account: 'acme' }]);
    await expect(listUserInstallations(fake(200, {}), 't')).rejects.toMatchObject({ status: 502 });
    await expect(listUserInstallations(fake(403, {}), 't')).rejects.toMatchObject({ status: 403 });
  });
});

describe('GitHub App installation and webhook calls (WP 1-16c)', () => {
  const ACME = {
    id: 11,
    app_id: 77,
    account: { login: 'Acme', type: 'Organization' },
    repository_selection: 'all',
    suspended_at: null,
  };

  it('lists installations with the App JWT and drops what it cannot use', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const list = await listAppInstallations(
      fake(
        200,
        [
          ACME,
          { ...ACME, id: 12, account: { login: 'octo', type: 'User' }, suspended_at: '2026-01-01' },
          { ...ACME, id: 13, account: { slug: 'enterprise' } },
          { ...ACME, id: 14, repository_selection: 'some' },
          'junk',
        ],
        calls,
      ),
      'eyJ.jwt',
    );
    expect(calls[0]).toMatchObject({
      url: 'https://api.github.com/app/installations?per_page=100',
      headers: { authorization: 'Bearer eyJ.jwt' },
    });
    expect(list).toEqual([
      {
        id: 11,
        appId: 77,
        account: { login: 'Acme', type: 'organization' },
        repositorySelection: 'all',
        suspended: false,
      },
      {
        id: 12,
        appId: 77,
        account: { login: 'octo', type: 'user' },
        repositorySelection: 'all',
        suspended: true,
      },
    ]);
    await expect(listAppInstallations(fake(401, {}), 'j')).rejects.toBeInstanceOf(GithubApiError);
    await expect(listAppInstallations(fake(200, {}), 'j')).rejects.toThrow('unexpected shape');
  });

  it('reads one installation, null when GitHub has none', async () => {
    const calls: { url: string }[] = [];
    expect(await getAppInstallation(fake(200, ACME, calls), 'j', 11)).toMatchObject({ id: 11 });
    expect(calls[0]?.url).toBe('https://api.github.com/app/installations/11');
    expect(await getAppInstallation(fake(404, {}), 'j', 11)).toBeNull();
    await expect(getAppInstallation(fake(500, {}), 'j', 11)).rejects.toBeInstanceOf(GithubApiError);
    await expect(getAppInstallation(fake(200, { id: 'x' }), 'j', 11)).rejects.toThrow(
      'unexpected shape',
    );
  });

  it('lists deliveries newest first and redelivers one', async () => {
    const deliveries = await listHookDeliveries(
      fake(200, [
        { id: 1, guid: 'a', event: 'ping', delivered_at: '2026-11-29T10:00:00Z' },
        { id: 2, guid: 'b', event: 'installation', delivered_at: '2026-11-29T12:00:00Z' },
        { id: 3, guid: null, event: 'ping', delivered_at: '2026-11-29T13:00:00Z' },
      ]),
      'j',
    );
    expect(deliveries.map((d) => d.guid)).toEqual(['b', 'a']);
    await expect(listHookDeliveries(fake(403, []), 'j')).rejects.toBeInstanceOf(GithubApiError);
    await expect(listHookDeliveries(fake(200, {}), 'j')).rejects.toThrow('unexpected shape');

    const calls: { method: string; url: string }[] = [];
    await redeliverHookDelivery(fake(202, {}, calls), 'j', 2);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.github.com/app/hook/deliveries/2/attempts',
    });
    await expect(redeliverHookDelivery(fake(422, {}), 'j', 2)).rejects.toBeInstanceOf(
      GithubApiError,
    );
    await expect(redeliverHookDelivery(fake(202, {}), 'j', -1)).rejects.toThrow('not valid');
  });

  it('reads the hook config: insecure_ssl as string or number, never the secret', async () => {
    const config = await getHookConfig(
      fake(200, { url: 'https://j.example/api/webhooks/github', insecure_ssl: 0, secret: '***' }),
      'j',
    );
    expect(config).toEqual({ url: 'https://j.example/api/webhooks/github', insecureSsl: '0' });
    expect(await getHookConfig(fake(200, { insecure_ssl: '1' }), 'j')).toEqual({
      url: null,
      insecureSsl: '1',
    });
    expect(await getHookConfig(fake(200, {}), 'j')).toEqual({ url: null, insecureSsl: null });
    await expect(getHookConfig(fake(401, {}), 'j')).rejects.toBeInstanceOf(GithubApiError);
  });
});

describe('the pinned transport', () => {
  let server: Server;
  let origin: string;
  const seen: { url: string | undefined; headers: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://evil.example.com/' }).end();
      } else if (req.url === '/huge') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x20));
      } else if (req.url === '/echo') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: req.headers['content-type'], body }));
        });
      } else if (req.url === '/text') {
        res.writeHead(200).end('not json');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // The test server is plain HTTP on loopback: a `local` rule pinned to it (ADR-0030), the way the
  // egress module allows any origin that is not GitHub.
  const egressFor = (target: string) =>
    createEgress({ rules: [{ kind: 'local', origin: target, addresses: ['127.0.0.1'] }] });
  const transport = () => createGithubTransport({ egress: egressFor(origin) });

  it('sends GitHub headers with a generic User-Agent and parses JSON', async () => {
    expect(await transport()({ method: 'GET', url: `${origin}/app`, headers: {} })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(seen.at(-1)?.headers).toMatchObject({
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'jury-forge',
    });
  });

  it('refuses any origin outside the pin before connecting, and credentials in the URL', async () => {
    const before = seen.length;
    const t = transport();
    for (const url of [
      'https://evil.example.com/app',
      `${origin.replace('127.0.0.1', 'localhost')}/app`,
      `http://user:pw@${origin.slice('http://'.length)}/app`,
    ]) {
      await expect(t({ method: 'GET', url, headers: {} })).rejects.toBeInstanceOf(
        GithubUnreachableError,
      );
    }
    expect(seen.length).toBe(before);
    // The default pin is api.github.com and github.com only.
    await expect(
      createGithubTransport()({ method: 'GET', url: `${origin}/app`, headers: {} }),
    ).rejects.toThrow(/not a GitHub origin/);
    await expect(
      createGithubTransport()({ method: 'GET', url: 'https://gist.github.com/x', headers: {} }),
    ).rejects.toThrow(/not a GitHub origin/);
  });

  it('sends a JSON body', async () => {
    expect(
      await transport()({ method: 'POST', url: `${origin}/echo`, headers: {}, json: { a: 'b' } }),
    ).toEqual({ status: 200, body: { type: 'application/json', body: '{"a":"b"}' } });
  });

  it('does not follow redirects', async () => {
    expect(await transport()({ method: 'GET', url: `${origin}/redirect`, headers: {} })).toEqual({
      status: 302,
      body: null,
    });
  });

  it('caps the body at 1 MiB and tolerates a non-JSON body', async () => {
    await expect(
      transport()({ method: 'GET', url: `${origin}/huge`, headers: {} }),
    ).rejects.toThrow(/1 MiB/);
    expect(await transport()({ method: 'GET', url: `${origin}/text`, headers: {} })).toEqual({
      status: 200,
      body: null,
    });
  });

  it('reports a refused connection as unreachable', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((resolve) => closed.close(resolve));
    const t = createGithubTransport({ egress: egressFor(dead) });
    await expect(t({ method: 'GET', url: `${dead}/app`, headers: {} })).rejects.toThrow(
      /did not answer: ECONNREFUSED/,
    );
  });
});
