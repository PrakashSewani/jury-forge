import { describe, expect, it } from 'vitest';
import {
  checkAddresses,
  EgressRefusal,
  type EgressRule,
  type InstanceSelf,
  parseTarget,
  pinLocalOrigin,
  ruleFor,
} from './policy.ts';

const GITHUB: EgressRule = { kind: 'hosted', origin: 'https://api.github.com' };
const PROVIDER: EgressRule = { kind: 'hosted', origin: 'https://api.provider.example:8443' };
const reason = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof EgressRefusal) return error.reason;
    throw error;
  }
};

describe('parseTarget', () => {
  it.each([
    ['not a url', 'invalid_url'],
    ['', 'invalid_url'],
    ['/relative', 'invalid_url'],
    ['ftp://api.github.com/', 'scheme_not_allowed'],
    ['file:///etc/passwd', 'scheme_not_allowed'],
    ['gopher://127.0.0.1:70/_x', 'scheme_not_allowed'],
    ['javascript:alert(1)', 'scheme_not_allowed'],
    ['data:text/plain,hi', 'scheme_not_allowed'],
    ['https://user:pass@api.github.com/', 'credentials_in_url'],
    ['https://token@api.github.com/', 'credentials_in_url'],
  ])('refuses %j as %s', (input, expected) => {
    expect(reason(() => parseTarget(input))).toBe(expected);
  });

  it('accepts http and https URLs without credentials', () => {
    expect(parseTarget('https://api.github.com/app?x=1').origin).toBe('https://api.github.com');
    expect(parseTarget('http://127.0.0.1:11434/v1').origin).toBe('http://127.0.0.1:11434');
  });
});

describe('ruleFor: the allowlist is the exact origin', () => {
  const rules = [GITHUB, PROVIDER];
  it.each([
    ['https://api.github.com/app', GITHUB],
    ['https://API.GITHUB.COM/app', GITHUB],
    ['https://api.github.com:443/app', GITHUB],
    ['https://api.provider.example:8443/v1/models', PROVIDER],
  ])('%s is allowlisted', (url, expected) => {
    expect(ruleFor(new URL(url), rules)).toBe(expected);
  });

  it.each([
    'https://api.github.com:8443/app', // another port
    'http://api.github.com/app', // another scheme
    'https://api.provider.example/v1', // default port, not 8443
    'https://api.github.com./app', // trailing dot
    'https://github.com/',
    'https://evil.api.github.com/',
    'https://api.github.com.evil.example/',
    'https://api.github.com@evil.example/', // userinfo: the host is evil.example
    'https://evil.example\\@api.github.com/', // backslash: the host is evil.example
    'https://evil.example#@api.github.com/',
    'https://evil.example/?@api.github.com',
    'https://xn--pi-api.github.com/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://2130706433/', // decimal 127.0.0.1
    'https://0x7f.1/',
    'https://0177.0.0.1/',
    'https://169.254.169.254/latest/meta-data/',
    'https://localhost/',
    'https://metadata.google.internal/',
  ])('%s is not', (url) => {
    // Some of these do not parse as written, which is a refusal too.
    let found: EgressRule | null = null;
    try {
      found = ruleFor(parseTarget(url), rules);
    } catch (error) {
      expect(error).toBeInstanceOf(EgressRefusal);
    }
    expect(found).toBeNull();
  });
});

describe('checkAddresses for a hosted rule', () => {
  const url = new URL('https://api.github.com/app');
  it('accepts public addresses over HTTPS', () => {
    expect(() => checkAddresses(GITHUB, url, ['140.82.112.5', '2606:4700::1'])).not.toThrow();
  });

  it.each([
    [['127.0.0.1']],
    [['10.0.0.1']],
    [['169.254.169.254']],
    [['::1']],
    [['fd00:ec2::254']],
    [['::ffff:7f00:1']],
    [['0.0.0.0']],
    [['100.64.0.1']],
    // One bad record spoils the answer: it is not a way to reach the private one.
    [['140.82.112.5', '10.0.0.1']],
    [['10.0.0.1', '140.82.112.5']],
    [['140.82.112.5', '169.254.169.254']],
  ])('refuses %j', (addresses) => {
    expect(reason(() => checkAddresses(GITHUB, url, addresses))).toBe('address_not_allowed');
  });

  it('refuses an empty answer and plain HTTP', () => {
    expect(reason(() => checkAddresses(GITHUB, url, []))).toBe('dns_empty');
    expect(
      reason(() => checkAddresses(GITHUB, new URL('http://api.github.com/'), ['140.82.112.5'])),
    ).toBe('scheme_not_allowed');
  });
});

describe('checkAddresses for a local rule (ADR-0030)', () => {
  const local = (origin: string, addresses: string[]): EgressRule => ({
    kind: 'local',
    origin,
    addresses,
  });

  it('accepts exactly the pinned loopback or private addresses, over HTTP', () => {
    expect(() =>
      checkAddresses(
        local('http://127.0.0.1:11434', ['127.0.0.1']),
        new URL('http://127.0.0.1:11434/'),
        ['127.0.0.1'],
      ),
    ).not.toThrow();
    expect(() =>
      checkAddresses(
        local('http://models.lan:8000', ['10.0.0.7']),
        new URL('http://models.lan:8000/'),
        ['10.0.0.7'],
      ),
    ).not.toThrow();
  });

  it('refuses a name that now resolves to an address that was not pinned (DNS rebinding)', () => {
    const rule = local('http://models.lan:8000', ['10.0.0.7']);
    const url = new URL('http://models.lan:8000/');
    expect(reason(() => checkAddresses(rule, url, ['10.0.0.8']))).toBe('address_changed');
    expect(reason(() => checkAddresses(rule, url, ['10.0.0.7', '10.0.0.8']))).toBe(
      'address_changed',
    );
    // Rebinding to a worse class is refused as the worse thing.
    expect(reason(() => checkAddresses(rule, url, ['169.254.169.254']))).toBe(
      'address_not_allowed',
    );
    expect(reason(() => checkAddresses(rule, url, ['127.0.0.1']))).toBe('address_changed');
  });

  it('spells one IPv6 address one way', () => {
    const rule = local('http://[fd12::5]:8000', ['fd12:0:0:0:0:0:0:5']);
    expect(() =>
      checkAddresses(rule, new URL('http://[fd12::5]:8000/'), ['fd12::5']),
    ).not.toThrow();
  });

  it('never reaches link-local or metadata, even when a rule pins them', () => {
    for (const address of ['169.254.169.254', '169.254.1.1', 'fe80::1', 'fd00:ec2::254']) {
      const host = address.includes(':') ? `[${address}]` : address;
      const rule = local(`http://${host}:80`, [address]);
      expect(reason(() => checkAddresses(rule, new URL(`http://${host}/`), [address]))).toBe(
        'address_not_allowed',
      );
    }
  });

  it('allows a public address only over HTTPS', () => {
    const http = local('http://models.example', ['93.184.216.34']);
    expect(
      reason(() => checkAddresses(http, new URL('http://models.example/'), ['93.184.216.34'])),
    ).toBe('scheme_not_allowed');
    const https = local('https://models.example', ['93.184.216.34']);
    expect(() =>
      checkAddresses(https, new URL('https://models.example/'), ['93.184.216.34']),
    ).not.toThrow();
  });

  it('refuses plain HTTP when any pinned address is public', () => {
    const rule = local('http://models.example', ['10.0.0.1', '93.184.216.34']);
    expect(
      reason(() =>
        checkAddresses(rule, new URL('http://models.example/'), ['10.0.0.1', '93.184.216.34']),
      ),
    ).toBe('scheme_not_allowed');
  });
});

describe('pinLocalOrigin: saving a local provider', () => {
  const self: InstanceSelf = {
    ports: [3000, 8080, 9464, 5432],
    addresses: ['172.28.0.10', '172.28.1.10'],
    hosts: ['app', 'worker', 'postgres', 'caddy', 'db.internal'],
  };
  const pin = (url: string, resolved: string[]) => pinLocalOrigin(url, resolved, self);

  it('pins a loopback server and a private server, over plain HTTP', () => {
    expect(pin('http://127.0.0.1:11434', ['127.0.0.1'])).toEqual({
      ok: true,
      plainHttp: true,
      rule: { kind: 'local', origin: 'http://127.0.0.1:11434', addresses: ['127.0.0.1'] },
    });
    const lan = pin('http://models.lan:8000/v1', ['192.168.1.20', '192.168.1.20']);
    expect(lan).toMatchObject({ ok: true, plainHttp: true });
    if (!lan.ok) throw new Error('expected a pin');
    expect(lan.rule).toEqual({
      kind: 'local',
      origin: 'http://models.lan:8000',
      addresses: ['192.168.1.20'],
    });
  });

  it('pins the Docker host gateway (a private address) too', () => {
    expect(pin('http://host.docker.internal:11434', ['172.17.0.1'])).toMatchObject({ ok: true });
  });

  it.each([
    ['http://169.254.169.254/', ['169.254.169.254'], 'address_not_allowed'],
    ['http://metadata.internal/', ['169.254.169.254'], 'address_not_allowed'],
    ['http://models.lan/', ['fe80::1'], 'address_not_allowed'],
    ['http://models.lan/', ['fd00:ec2::254'], 'address_not_allowed'],
    ['http://models.lan/', ['10.0.0.5', '169.254.169.254'], 'address_not_allowed'],
    ['http://models.lan/', ['100.64.0.9'], 'address_not_allowed'],
    ['http://models.example/', ['93.184.216.34'], 'scheme_not_allowed'], // plain HTTP to a public address
    ['http://models.lan/', [], 'dns_empty'],
    ['ftp://models.lan/', ['10.0.0.5'], 'scheme_not_allowed'],
    ['http://user:pw@models.lan/', ['10.0.0.5'], 'credentials_in_url'],
    ['nonsense', ['10.0.0.5'], 'invalid_url'],
  ])('refuses %s resolving to %j: %s', (url, resolved, expected) => {
    expect(pin(url, resolved)).toMatchObject({ ok: false, reason: expected });
  });

  it('accepts a public address over HTTPS', () => {
    expect(pin('https://models.example', ['93.184.216.34'])).toMatchObject({
      ok: true,
      plainHttp: false,
    });
  });

  it('refuses the instance itself: its own listeners, its database, and its own names', () => {
    // Loopback on the app, setup, metrics, or database port is this instance.
    expect(pin('http://127.0.0.1:8080', ['127.0.0.1'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    expect(pin('http://localhost:3000', ['127.0.0.1'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    expect(pin('http://127.0.0.1:9464/metrics', ['127.0.0.1'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    // The instance's own address on one of its ports, and the database by name.
    expect(pin('http://172.28.0.10:3000', ['172.28.0.10'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    expect(pin('http://postgres:5432', ['172.28.0.4'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    expect(pin('http://POSTGRES:11434', ['172.28.0.4'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    expect(pin('http://db.internal:5433', ['10.9.9.9'])).toMatchObject({
      ok: false,
      reason: 'instance_self',
    });
    // A model server next to it on another port is the point of the kind.
    expect(pin('http://172.28.0.10:11434', ['172.28.0.10'])).toMatchObject({ ok: true });
    expect(pin('http://127.0.0.1:11434', ['127.0.0.1'])).toMatchObject({ ok: true });
  });
});
