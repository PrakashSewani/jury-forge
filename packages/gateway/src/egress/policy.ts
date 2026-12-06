// The egress rule as pure decisions (technical-approach §3.11; ADR-0011; ADR-0030). A rule is one
// allowlisted origin (scheme, host, and port). A *hosted* rule (GitHub, a hosted model provider, a
// catalog) is HTTPS only and may reach public addresses only. A *local* rule (the `local` provider
// kind) is the owner's pinned exception: exactly the addresses saved with it, never link-local or
// metadata, and plain HTTP only when every one of them is loopback or private.
//
// Nothing here resolves a name or opens a socket: the caller passes the addresses a name resolved to.

import { isIP } from 'node:net';
import { classifyAddress, isLocalAllowed, isNonPublic } from './address.ts';

export interface HostedRule {
  kind: 'hosted';
  /** `https://<host>[:<port>]`, as `URL.origin` prints it. */
  origin: string;
}

export interface LocalRule {
  kind: 'local';
  /** `http(s)://<host>[:<port>]`. */
  origin: string;
  /** The addresses the host resolved to when the provider was saved (ADR-0030 §3). */
  addresses: readonly string[];
}

export type EgressRule = HostedRule | LocalRule;

export type RefusalReason =
  | 'invalid_url'
  | 'credentials_in_url'
  | 'scheme_not_allowed'
  | 'not_allowlisted'
  | 'address_not_allowed'
  | 'address_changed'
  | 'dns_error'
  | 'dns_empty'
  | 'redirect_refused'
  | 'too_many_redirects';

/** A request the egress rule refused. The message names the host and the reason, never a header. */
export class EgressRefusal extends Error {
  override name = 'EgressRefusal';
  readonly reason: RefusalReason;
  readonly host: string;
  /** The address (or its class) that was refused, when that is the reason. */
  readonly address: string | null;
  constructor(reason: RefusalReason, host: string, address: string | null = null) {
    super(`Egress refused (${reason}) for ${host}${address === null ? '' : ` at ${address}`}.`);
    this.reason = reason;
    this.host = host;
    this.address = address;
  }
}

/** A parsed request target: `http(s)` only, no credentials in the URL. Throws EgressRefusal. */
export function parseTarget(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new EgressRefusal('invalid_url', 'unparsable');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new EgressRefusal('scheme_not_allowed', url.hostname);
  }
  if (url.username !== '' || url.password !== '') {
    throw new EgressRefusal('credentials_in_url', url.hostname);
  }
  return url;
}

/** The bare host of a URL: no IPv6 brackets. */
export function hostnameOf(url: URL): string {
  const host = url.hostname;
  return host.startsWith('[') ? host.slice(1, -1) : host;
}

/** The rule whose origin is this URL's origin exactly, or null. */
export function ruleFor(url: URL, rules: readonly EgressRule[]): EgressRule | null {
  return rules.find((rule) => rule.origin === url.origin) ?? null;
}

/**
 * Whether `rule` allows a connection to a name that resolved to `addresses` (for an IP-literal URL,
 * the literal itself). Throws EgressRefusal. Every address must pass: one private record among
 * public ones refuses the whole answer, so a mixed answer cannot be used to reach the private one.
 */
export function checkAddresses(rule: EgressRule, url: URL, addresses: readonly string[]): void {
  const host = hostnameOf(url);
  if (addresses.length === 0) throw new EgressRefusal('dns_empty', host);
  if (rule.kind === 'hosted') {
    if (url.protocol !== 'https:') throw new EgressRefusal('scheme_not_allowed', host);
    for (const address of addresses) {
      if (classifyAddress(address) !== 'public') {
        throw new EgressRefusal(
          'address_not_allowed',
          host,
          `${address} (${classifyAddress(address)})`,
        );
      }
    }
    return;
  }
  const pinned = new Set(rule.addresses.map(canonicalAddress));
  for (const address of addresses) {
    if (!isLocalAllowed(address)) {
      throw new EgressRefusal(
        'address_not_allowed',
        host,
        `${address} (${classifyAddress(address)})`,
      );
    }
    if (!pinned.has(canonicalAddress(address))) {
      throw new EgressRefusal('address_changed', host, address);
    }
  }
  if (url.protocol === 'http:' && !addresses.every(isNonPublic)) {
    throw new EgressRefusal('scheme_not_allowed', host);
  }
}

/** Compressed, lower case: so `::1` and `0:0:0:0:0:0:0:1` are one address. */
export function canonicalAddress(address: string): string {
  if (isIP(address) === 6) {
    try {
      return new URL(`http://[${address}]/`).hostname.slice(1, -1);
    } catch {
      return address.toLowerCase();
    }
  }
  return address;
}

/**
 * The addresses a URL's host stands for before any DNS: the literal itself, or null for a name
 * (which the guarded lookup resolves and checks at connect time).
 */
export function literalAddress(url: URL): string | null {
  const host = hostnameOf(url);
  return isIP(host) === 0 ? null : host;
}

// ---------------------------------------------------------------------------------------------
// Saving a `local` provider (ADR-0030)

/** What the instance itself listens on and depends on, so a provider cannot be pointed at it. */
export interface InstanceSelf {
  /** The ports of the app, setup, and metrics listeners. */
  ports: readonly number[];
  /** This host's own addresses (besides loopback), as the container sees them. */
  addresses: readonly string[];
  /** Names that mean the instance or its database: `postgres`, `app`, the database host. */
  hosts: readonly string[];
}

export type LocalPin =
  | { ok: true; rule: LocalRule; plainHttp: boolean }
  | { ok: false; reason: RefusalReason | 'instance_self'; detail: string };

/**
 * Judges a `local` provider's URL given the addresses its host resolved to now, and returns the
 * rule to store: the origin and the pinned addresses (ADR-0030 §2 to §5). The caller saves it only
 * for the owner, after re-authentication, with an audit row.
 */
export function pinLocalOrigin(
  input: string,
  resolved: readonly string[],
  self: InstanceSelf,
): LocalPin {
  let url: URL;
  try {
    url = parseTarget(input);
  } catch (error) {
    if (error instanceof EgressRefusal) {
      return { ok: false, reason: error.reason, detail: error.message };
    }
    throw error;
  }
  const host = hostnameOf(url);
  const rule: LocalRule = {
    kind: 'local',
    origin: url.origin,
    addresses: [...new Set(resolved.map(canonicalAddress))],
  };
  try {
    checkAddresses(rule, url, resolved);
  } catch (error) {
    if (error instanceof EgressRefusal) {
      return { ok: false, reason: error.reason, detail: error.message };
    }
    throw error;
  }
  const port = Number(url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port);
  const own = new Set(self.addresses.map(canonicalAddress));
  const namedSelf = self.hosts.includes(host.toLowerCase());
  const addressIsSelf = rule.addresses.some(
    (address) => own.has(address) || classifyAddress(address) === 'loopback',
  );
  // This instance is its own name, or one of its own addresses on one of its own ports. Loopback on
  // another port is a model server next to it, which is the point of a `local` provider.
  if (namedSelf || (addressIsSelf && self.ports.includes(port))) {
    return {
      ok: false,
      reason: 'instance_self',
      detail: `${url.origin} is this instance or its database; a provider cannot point at it.`,
    };
  }
  return { ok: true, rule, plainHttp: url.protocol === 'http:' };
}
