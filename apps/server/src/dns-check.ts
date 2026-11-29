// The pre-save DNS check of Stage 1.5 (first-run-setup; owner decision 2026-11-28). The container
// cannot learn the host's public address without calling an outside service, so the check is:
// - the name has at least one A or AAAA record, else `dns_unresolved`;
// - none of them is outside the public address space, else `dns_private`. That covers private,
//   loopback, and link-local, plus the other special-purpose ranges no public host can have
//   (CGNAT, documentation, benchmarking, multicast, reserved; RFC 6890).
// Whether the name reaches this host is proven after the save (Caddy's issuance, or the ADR-0036
// proof in `front` mode). No egress beyond DNS. A resolver failure is `dns_error` (retryable),
// never a pass: a family that errored could hold a private record.

import { Resolver } from 'node:dns/promises';
import { BlockList } from 'node:net';

export interface DnsLookup {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

export type DnsCheck =
  | { ok: true; addresses: string[] }
  | { ok: false; reason: 'dns_unresolved' }
  | { ok: false; reason: 'dns_private'; addresses: string[] }
  | { ok: false; reason: 'dns_error'; detail: string };

/** The system resolver (in Compose, Docker's embedded DNS), with a short timeout. */
export function createDnsLookup(): DnsLookup {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  return {
    resolve4: (host) => resolver.resolve4(host),
    resolve6: (host) => resolver.resolve6(host),
  };
}

const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

/**
 * IPv4-mapped IPv6 (`::ffff:0:0/96`) is refused by prefix, not by a BlockList rule: BlockList
 * matches IPv4 addresses against a mapped IPv6 rule, so that rule would refuse every IPv4 address.
 */
export function isPublicAddress(address: string): boolean {
  if (!address.includes(':')) return !NOT_PUBLIC.check(address, 'ipv4');
  // The resolver returns compressed addresses, so a mapped one always starts with `::ffff:`.
  if (/^::ffff:/i.test(address)) return false;
  return !NOT_PUBLIC.check(address, 'ipv6');
}

const NO_RECORDS = new Set(['ENODATA', 'ENOTFOUND']);

export async function checkOriginDns(host: string, lookup: DnsLookup): Promise<DnsCheck> {
  const results = await Promise.allSettled([lookup.resolve4(host), lookup.resolve6(host)]);
  const addresses: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      addresses.push(...result.value);
      continue;
    }
    const code = (result.reason as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && NO_RECORDS.has(code)) continue;
    return { ok: false, reason: 'dns_error', detail: typeof code === 'string' ? code : 'unknown' };
  }
  if (addresses.length === 0) return { ok: false, reason: 'dns_unresolved' };
  const notPublic = addresses.filter((address) => !isPublicAddress(address));
  if (notPublic.length > 0) return { ok: false, reason: 'dns_private', addresses: notPublic };
  return { ok: true, addresses };
}
