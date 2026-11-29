import { describe, expect, it } from 'vitest';
import { checkOriginDns, type DnsLookup, isPublicAddress } from './dns-check.ts';

function lookup(v4: string[] | string, v6: string[] | string): DnsLookup {
  const answer = (value: string[] | string) =>
    typeof value === 'string'
      ? Promise.reject(Object.assign(new Error(value), { code: value }))
      : Promise.resolve(value);
  return { resolve4: () => answer(v4), resolve6: () => answer(v6) };
}

describe('isPublicAddress', () => {
  it.each([
    '10.1.2.3',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '192.0.2.10',
    '198.51.100.7',
    '203.0.113.9',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:10.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['93.184.215.14', '172.32.0.1', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001::200e'])(
    'accepts %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe('checkOriginDns', () => {
  it('passes a name whose records are all public', async () => {
    expect(
      await checkOriginDns('jury.example.com', lookup(['1.1.1.1'], ['2606:4700::1111'])),
    ).toEqual({ ok: true, addresses: ['1.1.1.1', '2606:4700::1111'] });
    expect(await checkOriginDns('jury.example.com', lookup(['1.1.1.1'], 'ENODATA'))).toEqual({
      ok: true,
      addresses: ['1.1.1.1'],
    });
  });

  it('is dns_unresolved with no A or AAAA record', async () => {
    expect(await checkOriginDns('nope.example.com', lookup('ENOTFOUND', 'ENOTFOUND'))).toEqual({
      ok: false,
      reason: 'dns_unresolved',
    });
    expect(await checkOriginDns('nope.example.com', lookup([], []))).toEqual({
      ok: false,
      reason: 'dns_unresolved',
    });
  });

  it('is dns_private when any record is not public, and names those records', async () => {
    expect(
      await checkOriginDns('mixed.example.com', lookup(['1.1.1.1', '192.168.1.5'], 'ENODATA')),
    ).toEqual({ ok: false, reason: 'dns_private', addresses: ['192.168.1.5'] });
  });

  it('is dns_error, never a pass, when one family fails to resolve', async () => {
    expect(await checkOriginDns('x.example.com', lookup(['1.1.1.1'], 'ETIMEOUT'))).toEqual({
      ok: false,
      reason: 'dns_error',
      detail: 'ETIMEOUT',
    });
    const odd: DnsLookup = {
      resolve4: () => Promise.reject(new Error('no code')),
      resolve6: () => Promise.resolve([]),
    };
    expect(await checkOriginDns('x.example.com', odd)).toEqual({
      ok: false,
      reason: 'dns_error',
      detail: 'unknown',
    });
  });
});
