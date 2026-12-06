// The DNS step of the egress rule, hooked into the connection itself. undici's `connect.lookup` runs
// when a socket is opened, with the answer the socket would use, so the addresses checked here are
// the addresses connected to: there is no gap between "check" and "use" for DNS rebinding to use.
// An answer is judged whole: one address that is not allowed refuses all of it.

import { lookup as systemLookup } from 'node:dns/promises';
import { checkAddresses, EgressRefusal, type EgressRule } from './policy.ts';

/** All addresses a name resolves to. The system resolver by default (it honours /etc/hosts). */
export type Resolve = (host: string) => Promise<string[]>;

export const resolveWithSystem: Resolve = async (host) => {
  const answers = await systemLookup(host, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
};

export interface GuardedLookupOptions {
  rules: readonly EgressRule[];
  resolve?: Resolve;
  /** Called for every refusal, with no secret in it. */
  onRefused?: (refusal: EgressRefusal) => void;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address?: string | { address: string; family: number }[],
  family?: number,
) => void;

export type GuardedLookup = (
  hostname: string,
  options: { all?: boolean; family?: number | string } | number,
  callback: LookupCallback,
) => void;

/**
 * Resolves `hostname` and returns it only when a rule for that host accepts every address. The
 * host is matched against the rules' origins, so a name nobody allowlisted is refused here too.
 */
export async function resolveGuarded(
  hostname: string,
  options: GuardedLookupOptions,
): Promise<string[]> {
  const resolve = options.resolve ?? resolveWithSystem;
  const host = hostname.toLowerCase();
  const candidates = options.rules.filter((rule) => new URL(rule.origin).hostname === host);
  if (candidates.length === 0) throw new EgressRefusal('not_allowlisted', host);
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new EgressRefusal('dns_error', host);
  }
  let first: EgressRefusal | null = null;
  for (const rule of candidates) {
    try {
      // The scheme is the rule's own: this step judges addresses, and `request` judged the URL.
      checkAddresses(rule, new URL(rule.origin), addresses);
      return addresses;
    } catch (error) {
      if (!(error instanceof EgressRefusal)) throw error;
      first ??= error;
    }
  }
  throw first as EgressRefusal;
}

export function createGuardedLookup(options: GuardedLookupOptions): GuardedLookup {
  return (hostname, lookupOptions, callback) => {
    const wantsAll = typeof lookupOptions === 'object' && lookupOptions.all === true;
    resolveGuarded(hostname, options).then(
      (addresses) => {
        const entries = addresses.map((address) => ({
          address,
          family: address.includes(':') ? 6 : 4,
        }));
        if (wantsAll) callback(null, entries);
        else callback(null, entries[0]?.address as string, entries[0]?.family as number);
      },
      (error: unknown) => {
        if (error instanceof EgressRefusal) options.onRefused?.(error);
        callback(error as NodeJS.ErrnoException);
      },
    );
  };
}
