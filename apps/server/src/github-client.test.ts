import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  convertManifest,
  createGithubTransport,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getAuthenticatedApp,
  MAX_RESPONSE_BYTES,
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

  const transport = () =>
    createGithubTransport({ allowedOrigins: [origin], dispatcher: new Agent() });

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
    // The default pin is api.github.com only.
    await expect(
      createGithubTransport()({ method: 'GET', url: `${origin}/app`, headers: {} }),
    ).rejects.toThrow(/not a GitHub origin/);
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
    const t = createGithubTransport({ allowedOrigins: [dead], dispatcher: new Agent() });
    await expect(t({ method: 'GET', url: `${dead}/app`, headers: {} })).rejects.toThrow(
      /did not answer: ECONNREFUSED/,
    );
  });
});
