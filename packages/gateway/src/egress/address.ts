// What kind of address an IP is, for the egress rule (technical-approach §3.11; security.md §8;
// ADR-0011 and ADR-0030). Every outbound connection is judged by the class of each address its name
// resolves to, never by the name.
//
// - `public`: ordinary internet addresses. The only class a hosted provider or GitHub may reach.
// - `loopback` and `private`: 127.0.0.0/8, ::1, RFC 1918, and RFC 4193 (fc00::/7). The `local`
//   provider kind may reach exactly the host the owner entered when it is one of these (ADR-0030).
// - `link_local`, `metadata`, and `special`: never reachable, with no override. `metadata` is the
//   cloud instance-metadata endpoints, including the ones that sit inside ranges that are otherwise
//   private or special. `special` is every other range no public host can have (CGNAT, documentation,
//   benchmarking, multicast, reserved, unspecified, RFC 6890), and IPv4-mapped IPv6, which would hide
//   an IPv4 address from a check on the IPv6 form.

import { BlockList, isIP } from 'node:net';

export type AddressClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link_local'
  | 'metadata'
  | 'special'
  | 'invalid';

type Range = readonly [network: string, prefix: number];

function listOf(family: 'ipv4' | 'ipv6', ranges: readonly Range[]): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of ranges) list.addSubnet(network, prefix, family);
  return list;
}

const LOOPBACK = {
  ipv4: listOf('ipv4', [['127.0.0.0', 8]]),
  ipv6: listOf('ipv6', [['::1', 128]]),
};
const PRIVATE = {
  ipv4: listOf('ipv4', [
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
  ]),
  ipv6: listOf('ipv6', [['fc00::', 7]]),
};
const LINK_LOCAL = {
  ipv4: listOf('ipv4', [['169.254.0.0', 16]]),
  ipv6: listOf('ipv6', [['fe80::', 10]]),
};
// Instance-metadata endpoints: AWS and Azure and GCP (169.254.169.254), AWS ECS tasks
// (169.254.170.2), AWS IPv6 (fd00:ec2::254), Alibaba (100.100.100.200), Oracle (192.0.0.192).
const METADATA = new BlockList();
for (const address of ['169.254.169.254', '169.254.170.2', '100.100.100.200', '192.0.0.192']) {
  METADATA.addAddress(address, 'ipv4');
}
METADATA.addAddress('fd00:ec2::254', 'ipv6');
const SPECIAL = {
  ipv4: listOf('ipv4', [
    ['0.0.0.0', 8],
    ['100.64.0.0', 10],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ]),
  ipv6: listOf('ipv6', [
    ['::', 96],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 32],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fec0::', 10],
    ['ff00::', 8],
  ]),
};

/** WHATWG's canonical form of an IPv6 literal (compressed, lower case, mapped IPv4 in hex), or null. */
function canonicalV6(address: string): string | null {
  try {
    const host = new URL(`http://[${address}]/`).hostname;
    return host.slice(1, -1);
  } catch {
    return null;
  }
}

/** The IPv4 address inside a canonical `::ffff:a:b` literal. */
function embeddedV4(canonical: string): string | null {
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (hex === null) return null;
  const high = Number.parseInt(hex[1] as string, 16);
  const low = Number.parseInt(hex[2] as string, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** The class of one IP address literal (v4 or v6); `invalid` when it is neither. */
export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  if (family === 0) return 'invalid';
  if (family === 4) return classify(address, 'ipv4');
  const canonical = canonicalV6(address);
  if (canonical === null) return 'invalid';
  // IPv4-mapped IPv6 hides an IPv4 address from a check on the IPv6 form, in any spelling. It is
  // refused as `special`, or as `metadata` when the embedded address is one (so the audit says why).
  if (canonical.startsWith('::ffff:')) {
    const inner = embeddedV4(canonical);
    return inner !== null && METADATA.check(inner, 'ipv4') ? 'metadata' : 'special';
  }
  return classify(canonical, 'ipv6');
}

function classify(address: string, key: 'ipv4' | 'ipv6'): AddressClass {
  if (METADATA.check(address, key)) return 'metadata';
  if (LOOPBACK[key].check(address, key)) return 'loopback';
  if (LINK_LOCAL[key].check(address, key)) return 'link_local';
  if (PRIVATE[key].check(address, key)) return 'private';
  if (SPECIAL[key].check(address, key)) return 'special';
  return 'public';
}

export function isPublicAddress(address: string): boolean {
  return classifyAddress(address) === 'public';
}

/**
 * The classes a `local` provider may reach (ADR-0030): loopback and private, and a public address
 * (which then needs HTTPS). Link-local, metadata, and the special ranges stay blocked, with no
 * override.
 */
export function isLocalAllowed(address: string): boolean {
  const kind = classifyAddress(address);
  return kind === 'loopback' || kind === 'private' || kind === 'public';
}

/** True for loopback and private: the only addresses that may be reached over plain HTTP. */
export function isNonPublic(address: string): boolean {
  const kind = classifyAddress(address);
  return kind === 'loopback' || kind === 'private';
}
