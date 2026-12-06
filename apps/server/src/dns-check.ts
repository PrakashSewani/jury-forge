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
import { isPublicAddress } from '@jury-forge/gateway';

/** The address classifier is the egress module's (WP 1-18): one rule for every outbound check. */
export { isPublicAddress };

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
