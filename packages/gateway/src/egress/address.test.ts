import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classifyAddress, isLocalAllowed, isNonPublic, isPublicAddress } from './address.ts';

describe('classifyAddress', () => {
  it.each([
    // public
    ['93.184.216.34', 'public'],
    ['140.82.112.5', 'public'],
    ['2606:4700:4700::1111', 'public'],
    ['2a00:1450:4001:81b::200e', 'public'],
    // loopback
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['::1', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback'],
    // private
    ['10.0.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['fc00::1', 'private'],
    ['fd12:3456:789a::1', 'private'],
    // link-local
    ['169.254.0.1', 'link_local'],
    ['fe80::1', 'link_local'],
    // cloud metadata, including the one that sits inside private IPv6 space
    ['169.254.169.254', 'metadata'],
    ['169.254.170.2', 'metadata'],
    ['fd00:ec2::254', 'metadata'],
    ['FD00:EC2:0:0:0:0:0:254', 'metadata'],
    ['100.100.100.200', 'metadata'],
    ['192.0.0.192', 'metadata'],
    // special ranges no public host can have
    ['0.0.0.0', 'special'],
    ['0.1.2.3', 'special'],
    ['100.64.0.1', 'special'],
    ['192.0.2.1', 'special'],
    ['198.18.0.1', 'special'],
    ['198.51.100.1', 'special'],
    ['203.0.113.9', 'special'],
    ['224.0.0.1', 'special'],
    ['239.255.255.250', 'special'],
    ['240.0.0.1', 'special'],
    ['255.255.255.255', 'special'],
    ['::', 'special'],
    ['2001:db8::1', 'special'],
    ['ff02::1', 'special'],
    ['fec0::1', 'special'],
    ['64:ff9b::7f00:1', 'special'],
    ['2002:7f00:1::', 'special'],
    // IPv4 hidden in IPv6, in every spelling
    ['::ffff:127.0.0.1', 'special'],
    ['::ffff:7f00:1', 'special'],
    ['0:0:0:0:0:ffff:7f00:1', 'special'],
    ['::FFFF:10.0.0.1', 'special'],
    ['::ffff:93.184.216.34', 'special'],
    ['::ffff:a9fe:a9fe', 'metadata'],
    ['::ffff:169.254.169.254', 'metadata'],
    ['::7f00:1', 'special'],
    // not addresses
    ['example.com', 'invalid'],
    ['', 'invalid'],
    ['1.2.3', 'invalid'],
    ['999.1.1.1', 'invalid'],
    ['fe80::1%eth0', 'invalid'],
  ] as const)('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  it('property: an IPv4 address in an IPv6 wrapper is never public, whatever the IPv4 address is', () => {
    fc.assert(
      fc.property(fc.ipV4(), (v4) => {
        const [a, b, c, d] = v4.split('.').map(Number) as [number, number, number, number];
        const hex = `::ffff:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
        return classifyAddress(`::ffff:${v4}`) !== 'public' && classifyAddress(hex) !== 'public';
      }),
    );
  });

  it('property: every address is exactly one class, and only public is public', () => {
    fc.assert(
      fc.property(fc.oneof(fc.ipV4(), fc.ipV6()), (address) => {
        const kind = classifyAddress(address);
        return (
          kind !== 'invalid' &&
          isPublicAddress(address) === (kind === 'public') &&
          isNonPublic(address) === (kind === 'loopback' || kind === 'private')
        );
      }),
    );
  });

  it('property: nothing in 10/8, 172.16/12, 192.168/16, or 127/8 is public', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(octet, octet, octet, fc.integer({ min: 16, max: 31 }), (a, b, c, second) =>
        [
          `10.${a}.${b}.${c}`,
          `172.${second}.${b}.${c}`,
          `192.168.${b}.${c}`,
          `127.${a}.${b}.${c}`,
        ].every((address) => !isPublicAddress(address)),
      ),
    );
  });
});

describe('what a local provider may reach (ADR-0030)', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['192.168.0.5', true],
    ['fd12::5', true],
    ['93.184.216.34', true], // allowed, but then only over HTTPS (policy.test.ts)
    ['169.254.169.254', false],
    ['169.254.1.1', false],
    ['fe80::1', false],
    ['fd00:ec2::254', false],
    ['100.64.0.1', false],
    ['0.0.0.0', false],
    ['::ffff:127.0.0.1', false],
  ])('%s: %s', (address, allowed) => {
    expect(isLocalAllowed(address)).toBe(allowed);
  });
});
