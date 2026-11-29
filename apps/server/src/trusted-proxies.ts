// `TRUSTED_PROXIES` (technical-approach §14; deployment.md §3, §4 C/C1; WP 1-16c): the peers the
// main server believes about `X-Forwarded-For`. The client address is then the right-most address
// in the chain that is not one of these peers (Fastify's `trustProxy`, through proxy-addr), so a
// value a client puts in the header itself is never taken. It keys the per-client limits and is
// the `ip` of audit rows on the main server. Unset, no peer is trusted and the socket address is
// used (Caddy's, in Compose).
//
// The value is a comma-separated list of IP addresses and CIDR blocks: the pinned Compose subnet of
// the bundled Caddy (`172.28.0.0/24`), plus, in the `front` variant, the subnet the tunnel agent
// or load balancer comes from. A prefix of 0 (`0.0.0.0/0`, `::/0`) is refused: it would let any
// client choose its own address.

import { BlockList, isIP } from 'node:net';

export interface TrustedProxies {
  /** The entries as given, normalized, for the start log. */
  readonly entries: readonly string[];
  trusts(address: string): boolean;
}

export class TrustedProxiesError extends Error {
  override name = 'TrustedProxiesError';
}

export function parseTrustedProxies(value: string): TrustedProxies {
  const list = new BlockList();
  const entries: string[] = [];
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0) {
    throw new TrustedProxiesError('TRUSTED_PROXIES must list at least one address or CIDR');
  }
  for (const part of parts) {
    const slash = part.indexOf('/');
    const address = slash === -1 ? part : part.slice(0, slash);
    const family = isIP(address);
    if (family === 0) {
      throw new TrustedProxiesError(
        `TRUSTED_PROXIES entry ${entries.length + 1} is not an IP address or CIDR`,
      );
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    const max = family === 4 ? 32 : 128;
    if (slash === -1) {
      list.addAddress(address, type);
      entries.push(address);
      continue;
    }
    const prefixText = part.slice(slash + 1);
    const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : Number.NaN;
    if (!Number.isInteger(prefix) || prefix > max) {
      throw new TrustedProxiesError(
        `TRUSTED_PROXIES entry ${entries.length + 1} has a prefix outside 0-${max}`,
      );
    }
    if (prefix === 0) {
      throw new TrustedProxiesError(
        'TRUSTED_PROXIES must not trust every address (/0): name the proxy subnet',
      );
    }
    list.addSubnet(address, prefix, type);
    entries.push(`${address}/${prefix}`);
  }
  return {
    entries,
    trusts(peer: string): boolean {
      const plain = unmapped(peer);
      const family = isIP(plain);
      if (family === 0) return false;
      return list.check(plain, family === 4 ? 'ipv4' : 'ipv6');
    },
  };
}

/** `::ffff:172.28.0.5` is the IPv4 peer of a dual-stack socket. */
function unmapped(address: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match === null ? address : (match[1] as string);
}
