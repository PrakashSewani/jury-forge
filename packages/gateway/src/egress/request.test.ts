// The egress module end to end: real loopback servers for the `local` path (plain HTTP to a pinned
// address), undici's MockAgent for hosted origins (no TLS needed to judge redirects), and the
// guarded lookup itself for DNS answers. This is the SSRF corpus of WP 1-18.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedLookup, resolveGuarded } from './guarded-lookup.ts';
import { EgressRefusal, type EgressRule } from './policy.ts';
import { createEgress, EgressTransportError } from './request.ts';

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
let server: Server;
let port: number;
let handler: Handler = (_request, response) => response.end('ok');

beforeAll(async () => {
  server = createServer((request, response) => handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const localRule = (): EgressRule => ({
  kind: 'local',
  origin: `http://127.0.0.1:${port}`,
  addresses: ['127.0.0.1'],
});
const refusalOf = async (promise: Promise<unknown>): Promise<EgressRefusal> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EgressRefusal) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('a local rule over plain HTTP to its pinned address', () => {
  it('reaches the server and returns status, headers, and body', async () => {
    handler = (_request, response) => response.setHeader('x-seen', '1').end('hello');
    const egress = createEgress({ rules: [localRule()] });
    const answer = await egress.request(`http://127.0.0.1:${port}/v1/models`);
    expect(answer.status).toBe(200);
    expect(answer.headers['x-seen']).toBe('1');
    expect(answer.body.toString()).toBe('hello');
    await egress.close();
  });

  it('sends the method, headers, and body it was given', async () => {
    let seen = '';
    handler = (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen = `${request.method} ${request.headers['x-test']} ${Buffer.concat(chunks).toString()}`;
        response.end('done');
      });
    };
    const egress = createEgress({ rules: [localRule()] });
    await egress.request(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'x-test': 'yes', 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(seen).toBe('POST yes {"a":1}');
    await egress.close();
  });

  it('returns a redirect as it is by default, and refuses to follow one when asked (ADR-0030 §3)', async () => {
    handler = (_request, response) => {
      response.statusCode = 302;
      response.setHeader('location', 'http://169.254.169.254/latest/meta-data/');
      response.end();
    };
    const refused: EgressRefusal[] = [];
    const egress = createEgress({ rules: [localRule()], onRefused: (r) => refused.push(r) });
    const plain = await egress.request(`http://127.0.0.1:${port}/`);
    expect(plain.status).toBe(302);
    const error = await refusalOf(egress.request(`http://127.0.0.1:${port}/`, { redirects: 3 }));
    expect(error.reason).toBe('redirect_refused');
    expect(refused.map((r) => r.reason)).toEqual(['redirect_refused']);
    await egress.close();
  });

  it('refuses a URL that is not this rule’s origin before connecting', async () => {
    const egress = createEgress({ rules: [localRule()] });
    for (const [url, reason] of [
      [`http://127.0.0.1:${port + 1}/`, 'not_allowlisted'],
      [`https://127.0.0.1:${port}/`, 'not_allowlisted'],
      [`http://localhost:${port}/`, 'not_allowlisted'],
      ['http://169.254.169.254/latest/meta-data/', 'not_allowlisted'],
      [`http://user:pw@127.0.0.1:${port}/`, 'credentials_in_url'],
      ['ftp://127.0.0.1/', 'scheme_not_allowed'],
      ['nonsense', 'invalid_url'],
    ] as const) {
      expect((await refusalOf(egress.request(url))).reason).toBe(reason);
    }
    await egress.close();
  });

  it('refuses a rule whose pinned address is link-local, even though the rule exists', async () => {
    const rule: EgressRule = {
      kind: 'local',
      origin: 'http://169.254.169.254',
      addresses: ['169.254.169.254'],
    };
    const egress = createEgress({ rules: [rule] });
    expect((await refusalOf(egress.request('http://169.254.169.254/'))).reason).toBe(
      'address_not_allowed',
    );
    await egress.close();
  });

  it('stops a response larger than the cap, by its declared length and by what it streams', async () => {
    handler = (_request, response) => response.end('x'.repeat(2048));
    const egress = createEgress({ rules: [localRule()] });
    await expect(
      egress.request(`http://127.0.0.1:${port}/`, { maxBytes: 1024 }),
    ).rejects.toMatchObject({
      name: 'EgressTransportError',
      code: 'too_large',
    });
    // Chunked: no length is declared, so the cap is enforced while reading.
    handler = (_request, response) => {
      response.write('y'.repeat(600));
      setTimeout(() => response.end('y'.repeat(600)), 10);
    };
    await expect(
      egress.request(`http://127.0.0.1:${port}/`, { maxBytes: 1000 }),
    ).rejects.toMatchObject({
      code: 'too_large',
    });
    const fits = await egress.request(`http://127.0.0.1:${port}/`, { maxBytes: 1200 });
    expect(fits.body).toHaveLength(1200);
    await egress.close();
  });

  it('times out a server that never answers, and one that stops mid-body', async () => {
    handler = () => {};
    const egress = createEgress({ rules: [localRule()] });
    await expect(
      egress.request(`http://127.0.0.1:${port}/`, { timeoutMs: 150 }),
    ).rejects.toMatchObject({
      name: 'EgressTransportError',
      code: 'timeout',
    });
    handler = (_request, response) => response.write('partial');
    await expect(
      egress.request(`http://127.0.0.1:${port}/`, { timeoutMs: 150 }),
    ).rejects.toMatchObject({
      code: 'timeout',
    });
    await egress.close();
  });

  it('honours the caller’s own abort signal', async () => {
    handler = () => {};
    const egress = createEgress({ rules: [localRule()] });
    const controller = new AbortController();
    const pending = egress.request(`http://127.0.0.1:${port}/`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toBeInstanceOf(EgressTransportError);
    await egress.close();
  });

  it('reports a refused connection as a transport failure, not a refusal', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const egress = createEgress({
      rules: [{ kind: 'local', origin: `http://127.0.0.1:${deadPort}`, addresses: ['127.0.0.1'] }],
    });
    await expect(egress.request(`http://127.0.0.1:${deadPort}/`)).rejects.toMatchObject({
      name: 'EgressTransportError',
      code: 'connection',
    });
    await egress.close();
  });
});

describe('a hosted rule', () => {
  const hosted = (origin: string): EgressRule => ({ kind: 'hosted', origin });

  it('refuses a name that resolves to a private, loopback, link-local, or metadata address', async () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.0.9',
      '169.254.169.254',
      '::1',
      'fd00:ec2::254',
      '::ffff:7f00:1',
    ]) {
      const refused: EgressRefusal[] = [];
      const egress = createEgress({
        rules: [hosted('https://api.provider.example')],
        resolve: async () => [address],
        onRefused: (r) => refused.push(r),
      });
      const error = await refusalOf(egress.request('https://api.provider.example/v1/models'));
      expect(error.reason).toBe('address_not_allowed');
      expect(refused).toHaveLength(1);
      await egress.close();
    }
  });

  it('refuses an answer with one private record among public ones, and no answer, and a resolver error', async () => {
    const answers: Record<string, () => Promise<string[]>> = {
      mixed: async () => ['93.184.216.34', '10.0.0.1'],
      empty: async () => [],
      error: async () => {
        throw new Error('SERVFAIL');
      },
    };
    const expected = {
      mixed: 'address_not_allowed',
      empty: 'dns_empty',
      error: 'dns_error',
    } as const;
    for (const [name, resolve] of Object.entries(answers) as [
      keyof typeof expected,
      () => Promise<string[]>,
    ][]) {
      const egress = createEgress({ rules: [hosted('https://api.provider.example')], resolve });
      expect((await refusalOf(egress.request('https://api.provider.example/'))).reason).toBe(
        expected[name],
      );
      await egress.close();
    }
  });

  it('refuses plain HTTP, an IP literal, another host, another port, and a URL with credentials', async () => {
    const egress = createEgress({
      rules: [hosted('https://api.provider.example')],
      resolve: async () => ['93.184.216.34'],
    });
    for (const [url, reason] of [
      ['http://api.provider.example/', 'not_allowlisted'],
      ['https://api.provider.example:8443/', 'not_allowlisted'],
      ['https://127.0.0.1/', 'not_allowlisted'],
      ['https://[::1]/', 'not_allowlisted'],
      ['https://2130706433/', 'not_allowlisted'],
      ['https://169.254.169.254/', 'not_allowlisted'],
      ['https://other.example/', 'not_allowlisted'],
      ['https://api.provider.example@evil.example/', 'credentials_in_url'], // refused before the host is read
      ['https://user:pw@api.provider.example/', 'credentials_in_url'],
    ] as const) {
      expect((await refusalOf(egress.request(url))).reason).toBe(reason);
    }
    await egress.close();
  });

  it('never puts a header or a body in a refusal', async () => {
    const refused: EgressRefusal[] = [];
    const egress = createEgress({
      rules: [hosted('https://api.provider.example')],
      resolve: async () => ['10.0.0.1'],
      onRefused: (r) => refused.push(r),
    });
    await refusalOf(
      egress.request('https://api.provider.example/v1', {
        headers: { authorization: 'Bearer sk-secret-key' },
        body: 'code: password=hunter2',
      }),
    );
    expect(
      JSON.stringify(refused.map((r) => [r.message, r.host, r.address, r.reason])),
    ).not.toMatch(/sk-secret|hunter2/);
    await egress.close();
  });

  describe('redirects, with undici’s MockAgent standing in for the network', () => {
    function mocked(rules: EgressRule[]) {
      const agent = new MockAgent();
      agent.disableNetConnect();
      const refused: EgressRefusal[] = [];
      const egress = createEgress({
        rules,
        dispatcher: agent,
        resolve: async () => ['93.184.216.34'],
        onRefused: (r) => refused.push(r),
      });
      return { agent, egress, refused };
    }

    it('follows an allowlisted redirect when asked, and strips credentials when the origin changes', async () => {
      const { agent, egress } = mocked([
        hosted('https://a.provider.example'),
        hosted('https://b.provider.example'),
      ]);
      let secondHeaders: Record<string, unknown> = {};
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/start', method: 'GET' })
        .reply(302, '', { headers: { location: 'https://b.provider.example/final' } });
      agent
        .get('https://b.provider.example')
        .intercept({ path: '/final', method: 'GET' })
        .reply(200, (options) => {
          secondHeaders = options.headers as Record<string, unknown>;
          return 'arrived';
        });
      const answer = await egress.request('https://a.provider.example/start', {
        redirects: 2,
        headers: { authorization: 'Bearer sk-key', 'x-api-key': 'k', accept: 'application/json' },
      });
      expect(answer.body.toString()).toBe('arrived');
      expect(answer.url).toBe('https://b.provider.example/final');
      expect(secondHeaders['authorization']).toBeUndefined();
      expect(secondHeaders['x-api-key']).toBeUndefined();
      expect(secondHeaders['accept']).toBe('application/json');
    });

    it('keeps credentials on a same-origin redirect', async () => {
      const { agent, egress } = mocked([hosted('https://a.provider.example')]);
      let headers: Record<string, unknown> = {};
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/old' })
        .reply(301, '', { headers: { location: '/new' } });
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/new' })
        .reply(200, (options) => {
          headers = options.headers as Record<string, unknown>;
          return 'ok';
        });
      await egress.request('https://a.provider.example/old', {
        redirects: 1,
        headers: { authorization: 'Bearer k' },
      });
      expect(headers['authorization']).toBe('Bearer k');
    });

    it.each([
      ['https://169.254.169.254/latest/meta-data/', 'not_allowlisted'],
      ['http://127.0.0.1/admin', 'not_allowlisted'],
      ['https://other.example/', 'not_allowlisted'],
      ['http://a.provider.example/downgrade', 'not_allowlisted'],
      ['ftp://a.provider.example/', 'scheme_not_allowed'],
      ['https://user:pw@a.provider.example/', 'credentials_in_url'],
    ] as const)('re-validates a redirect to %s: refused as %s', async (location, reason) => {
      const { agent, egress, refused } = mocked([hosted('https://a.provider.example')]);
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/start' })
        .reply(302, '', { headers: { location } });
      expect(
        (await refusalOf(egress.request('https://a.provider.example/start', { redirects: 3 })))
          .reason,
      ).toBe(reason);
      expect(refused.map((r) => r.reason)).toEqual([reason]);
    });

    it('returns a 3xx untouched when no redirects are asked for', async () => {
      const { agent, egress } = mocked([hosted('https://a.provider.example')]);
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/start' })
        .reply(302, '', { headers: { location: 'https://169.254.169.254/' } });
      const answer = await egress.request('https://a.provider.example/start');
      expect(answer.status).toBe(302);
    });

    it('stops a redirect loop at the number allowed', async () => {
      const { agent, egress } = mocked([hosted('https://a.provider.example')]);
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/loop' })
        .reply(302, '', { headers: { location: '/loop' } })
        .persist();
      expect(
        (await refusalOf(egress.request('https://a.provider.example/loop', { redirects: 2 })))
          .reason,
      ).toBe('too_many_redirects');
    });

    it('turns a 302 POST into a GET without the body, and keeps a 307’s method and body', async () => {
      const { agent, egress } = mocked([hosted('https://a.provider.example')]);
      const seen: string[] = [];
      for (const [from, status, to] of [
        ['/p302', 302, '/g'],
        ['/p307', 307, '/k'],
      ] as const) {
        agent
          .get('https://a.provider.example')
          .intercept({ path: from, method: 'POST' })
          .reply(status, '', { headers: { location: to } });
      }
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/g' })
        .reply(200, (o) => {
          seen.push(`${o.method} ${String(o.body)}`);
          return '';
        });
      agent
        .get('https://a.provider.example')
        .intercept({ path: '/k', method: 'POST' })
        .reply(200, (o) => {
          seen.push(`${o.method} ${String(o.body)}`);
          return '';
        });
      await egress.request('https://a.provider.example/p302', {
        method: 'POST',
        body: 'data',
        redirects: 1,
        headers: { 'content-type': 'text/plain' },
      });
      await egress.request('https://a.provider.example/p307', {
        method: 'POST',
        body: 'data',
        redirects: 1,
      });
      expect(seen).toEqual(['GET undefined', 'POST data']);
    });
  });
});

describe('through an HTTP proxy', () => {
  it('judges the addresses first, because the proxy resolves names itself', async () => {
    const refused: EgressRefusal[] = [];
    const rules: EgressRule[] = [{ kind: 'hosted', origin: 'https://api.provider.example' }];
    const blocked = createEgress({
      rules,
      proxyUrl: 'http://127.0.0.1:9',
      resolve: async () => ['10.0.0.1'],
      onRefused: (r) => refused.push(r),
    });
    expect((await refusalOf(blocked.request('https://api.provider.example/'))).reason).toBe(
      'address_not_allowed',
    );
    // A public answer passes the rule and then fails to reach the (absent) proxy.
    const open = createEgress({
      rules,
      proxyUrl: 'http://127.0.0.1:9',
      resolve: async () => ['93.184.216.34'],
    });
    await expect(
      open.request('https://api.provider.example/', { timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(EgressTransportError);
    await blocked.close();
    await open.close();
  });
});

describe('the guarded lookup, which runs at connect time', () => {
  const rules: EgressRule[] = [
    { kind: 'hosted', origin: 'https://api.provider.example' },
    { kind: 'local', origin: 'http://models.lan:8000', addresses: ['10.0.0.7'] },
  ];
  const answers: Record<string, string[]> = {
    'api.provider.example': ['93.184.216.34'],
    'models.lan': ['10.0.0.7'],
  };
  const resolve = async (host: string) => answers[host] ?? [];

  it('returns the checked addresses, in the shape net.connect asks for', async () => {
    const lookup = createGuardedLookup({ rules, resolve });
    const all = await new Promise((done, fail) =>
      lookup('api.provider.example', { all: true }, (error, result) =>
        error ? fail(error) : done(result),
      ),
    );
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }]);
    const one = await new Promise<unknown[]>((done, fail) =>
      lookup('models.lan', {}, (error, address, family) =>
        error ? fail(error) : done([address, family]),
      ),
    );
    expect(one).toEqual(['10.0.0.7', 4]);
  });

  it('refuses at connect time what changed after the check: a rebinding answer', async () => {
    const rebound: Record<string, string[]> = {
      'api.provider.example': ['10.0.0.1'],
      'models.lan': ['10.0.0.8'],
    };
    const refused: string[] = [];
    const lookup = createGuardedLookup({
      rules,
      resolve: async (host) => rebound[host] ?? [],
      onRefused: (r) => refused.push(r.reason),
    });
    for (const host of ['api.provider.example', 'models.lan']) {
      const error = await new Promise<unknown>((done) =>
        lookup(host, { all: true }, (e) => done(e)),
      );
      expect(error).toBeInstanceOf(EgressRefusal);
    }
    expect(refused).toEqual(['address_not_allowed', 'address_changed']);
  });

  it('refuses a host nobody allowlisted, without resolving it', async () => {
    let resolved = 0;
    await expect(
      resolveGuarded('evil.example', {
        rules,
        resolve: async () => {
          resolved += 1;
          return ['93.184.216.34'];
        },
      }),
    ).rejects.toMatchObject({ reason: 'not_allowlisted' });
    expect(resolved).toBe(0);
  });

  it('judges the host case-insensitively', async () => {
    await expect(resolveGuarded('API.Provider.Example', { rules, resolve })).resolves.toEqual([
      '93.184.216.34',
    ]);
  });
});
