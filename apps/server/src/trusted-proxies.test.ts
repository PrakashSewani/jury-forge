import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { parseTrustedProxies, TrustedProxiesError } from './trusted-proxies.ts';

describe('parseTrustedProxies', () => {
  it('reads CIDRs and single addresses, IPv4 and IPv6', () => {
    const proxies = parseTrustedProxies(' 172.28.0.0/24, 10.1.2.3 ,fd00::/8 ');
    expect(proxies.entries).toEqual(['172.28.0.0/24', '10.1.2.3', 'fd00::/8']);
    expect(proxies.trusts('172.28.0.5')).toBe(true);
    expect(proxies.trusts('::ffff:172.28.0.200')).toBe(true);
    expect(proxies.trusts('172.28.1.5')).toBe(false);
    expect(proxies.trusts('10.1.2.3')).toBe(true);
    expect(proxies.trusts('10.1.2.4')).toBe(false);
    expect(proxies.trusts('fd12::1')).toBe(true);
    expect(proxies.trusts('2001:db8::1')).toBe(false);
    expect(proxies.trusts('not-an-ip')).toBe(false);
  });

  it.each([
    ['', 'at least one'],
    [' , ', 'at least one'],
    ['0.0.0.0/0', 'every address'],
    ['::/0', 'every address'],
    ['172.28.0.0/33', 'prefix outside 0-32'],
    ['fd00::/129', 'prefix outside 0-128'],
    ['172.28.0.0/x', 'prefix outside'],
    ['caddy', 'entry 1 is not an IP'],
    ['10.0.0.1, 300.1.1.1', 'entry 2 is not an IP'],
  ])('refuses %j', (value, message) => {
    expect(() => parseTrustedProxies(value)).toThrow(TrustedProxiesError);
    expect(() => parseTrustedProxies(value)).toThrow(message);
  });

  it('gives Fastify the right-most untrusted X-Forwarded-For address as request.ip', async () => {
    const proxies = parseTrustedProxies('127.0.0.1/32, 172.28.1.0/24');
    const app = Fastify({ trustProxy: (address: string) => proxies.trusts(address) });
    app.get('/', async (request) => ({ ip: request.ip }));
    const ip = async (xff?: string, remoteAddress = '127.0.0.1') =>
      (
        await app.inject({
          url: '/',
          remoteAddress,
          headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
        })
      ).json().ip;
    expect(await ip()).toBe('127.0.0.1');
    expect(await ip('203.0.113.7')).toBe('203.0.113.7');
    // A forged first entry is ignored; trusted hops (the tunnel agent) are skipped.
    expect(await ip('6.6.6.6, 203.0.113.7, 172.28.1.4')).toBe('203.0.113.7');
    // From an untrusted peer the header is ignored entirely.
    expect(await ip('203.0.113.7', '198.51.100.1')).toBe('198.51.100.1');
    await app.close();
  });
});
