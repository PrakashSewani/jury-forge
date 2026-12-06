// The one outbound HTTP path (technical-approach §3.11; ADR-0011; ADR-0030). Every request:
// - is for an allowlisted origin, exactly (scheme, host, and port), without credentials in the URL;
// - is HTTPS, except to a `local` rule whose pinned addresses are all loopback or private;
// - connects only to addresses the rule accepts, checked at connect time (guarded-lookup.ts), and
//   for an IP-literal URL before it, since a literal never reaches DNS;
// - follows no redirect by default. When asked to, it re-validates each hop against the allowlist
//   and the address rule, drops credentials when the origin changes, and never follows one from a
//   `local` rule (ADR-0030 §3);
// - has a time cap and a response size cap, enforced while streaming.
// With an HTTP proxy the proxy resolves names itself, so the address rule is checked first by this
// process's own resolution (best effort: the proxy's own policy is then the operator's concern).

import { Agent, type Dispatcher, ProxyAgent, request as undiciRequest } from 'undici';
import {
  createGuardedLookup,
  type Resolve,
  resolveGuarded,
  resolveWithSystem,
} from './guarded-lookup.ts';
import {
  checkAddresses,
  EgressRefusal,
  type EgressRule,
  literalAddress,
  parseTarget,
  ruleFor,
} from './policy.ts';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 5;

export interface EgressOptions {
  rules: readonly EgressRule[];
  resolve?: Resolve;
  /** `HTTPS_PROXY`; none by default. */
  proxyUrl?: string | null;
  /** Called for every refusal. It gets the reason and the host, never headers or a body. */
  onRefused?: (refusal: EgressRefusal) => void;
  /** Overrides the dispatcher; for tests. */
  dispatcher?: Dispatcher;
}

export interface EgressInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  /** How many redirects to follow, re-validating each. Default 0: a 3xx is returned as it is. */
  redirects?: number;
  signal?: AbortSignal;
}

export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  /** The URL the answer came from, after any redirect. */
  url: string;
}

export type TransportFailure = 'timeout' | 'too_large' | 'connection';

/** The request was allowed but did not complete. */
export class EgressTransportError extends Error {
  override name = 'EgressTransportError';
  readonly code: TransportFailure;
  /** The system error code behind a `connection` failure (for example `ECONNREFUSED`), if any. */
  readonly detail: string | null;
  constructor(code: TransportFailure, message: string, detail: string | null = null) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key'];

export interface Egress {
  request(url: string, init?: EgressInit): Promise<EgressResponse>;
  /** The rules, as given. */
  rules: readonly EgressRule[];
  close(): Promise<void>;
}

export function createEgress(options: EgressOptions): Egress {
  const resolve = options.resolve ?? resolveWithSystem;
  const guard = {
    rules: options.rules,
    resolve,
    ...(options.onRefused === undefined ? {} : { onRefused: options.onRefused }),
  };
  const proxied =
    options.proxyUrl !== undefined && options.proxyUrl !== null && options.proxyUrl !== '';
  const dispatcher =
    options.dispatcher ??
    (proxied
      ? new ProxyAgent({ uri: options.proxyUrl as string })
      : new Agent({ connect: { lookup: createGuardedLookup(guard) } as never }));

  const refuse = (refusal: EgressRefusal): never => {
    options.onRefused?.(refusal);
    throw refusal;
  };

  /** The policy stage for one hop: the rule, and the addresses we can know before connecting. */
  async function admit(target: URL): Promise<EgressRule> {
    const rule = ruleFor(target, options.rules);
    if (rule === null) return refuse(new EgressRefusal('not_allowlisted', target.hostname));
    try {
      const literal = literalAddress(target);
      if (literal !== null) checkAddresses(rule, target, [literal]);
      else if (proxied) checkAddresses(rule, target, await resolveGuarded(target.hostname, guard));
      else if (target.protocol === 'http:' && rule.kind === 'hosted') {
        throw new EgressRefusal('scheme_not_allowed', target.hostname);
      }
    } catch (error) {
      if (error instanceof EgressRefusal) return refuse(error);
      throw error;
    }
    return rule;
  }

  async function request(input: string, init: EgressInit = {}): Promise<EgressResponse> {
    const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = init.maxBytes ?? DEFAULT_MAX_BYTES;
    const redirectsLeft = Math.min(init.redirects ?? 0, MAX_REDIRECTS);
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(init.signal === undefined ? [] : [init.signal]),
    ]);

    let url: URL;
    try {
      url = parseTarget(input);
    } catch (error) {
      if (error instanceof EgressRefusal) return refuse(error);
      throw error;
    }
    let method = init.method ?? 'GET';
    let headers = { ...(init.headers ?? {}) };
    let body = init.body;
    let followed = 0;
    for (;;) {
      const rule = await admit(url);
      let response: Dispatcher.ResponseData;
      try {
        response = await undiciRequest(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          dispatcher,
          signal,
          // undici's `request` follows no redirects; the loop below decides.
        });
      } catch (error) {
        throw translate(error, signal, options.onRefused);
      }
      const status = response.statusCode;
      const location = response.headers['location'];
      if (status >= 300 && status < 400 && typeof location === 'string' && redirectsLeft > 0) {
        discard(response);
        if (rule.kind === 'local')
          return refuse(new EgressRefusal('redirect_refused', url.hostname));
        if (followed >= redirectsLeft) {
          return refuse(new EgressRefusal('too_many_redirects', url.hostname));
        }
        followed += 1;
        let next: URL;
        try {
          next = parseTarget(new URL(location, url));
        } catch (error) {
          if (error instanceof EgressRefusal) return refuse(error);
          throw error;
        }
        if (next.origin !== url.origin) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !CREDENTIAL_HEADERS.includes(name.toLowerCase()),
            ),
          );
        }
        if (status === 301 || status === 302 || status === 303) {
          method = method === 'HEAD' ? 'HEAD' : 'GET';
          body = undefined;
          headers = Object.fromEntries(
            Object.entries(headers).filter(([name]) => !name.toLowerCase().startsWith('content-')),
          );
        }
        url = next;
        continue;
      }
      return {
        status,
        headers: response.headers,
        body: await readCapped(response, maxBytes, signal),
        url: url.toString(),
      };
    }
  }

  return {
    request,
    rules: options.rules,
    close: () => dispatcher.close(),
  };
}

/** Abandons a response body. undici reports the abort as an error on it, so it is listened to first. */
function discard(response: Dispatcher.ResponseData): void {
  response.body.on('error', () => {});
  response.body.destroy();
}

async function readCapped(
  response: Dispatcher.ResponseData,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const declared = Number(response.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    discard(response);
    throw new EgressTransportError('too_large', `The response is larger than ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        discard(response);
        throw new EgressTransportError(
          'too_large',
          `The response is larger than ${maxBytes} bytes.`,
        );
      }
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    if (error instanceof EgressTransportError) throw error;
    throw translate(error, signal);
  }
  return Buffer.concat(chunks);
}

/** A refusal from the guarded lookup stays a refusal; anything else is a transport failure. */
function translate(
  error: unknown,
  signal: AbortSignal,
  onRefused?: (refusal: EgressRefusal) => void,
): Error {
  void onRefused;
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (error instanceof EgressRefusal) return error;
  if (cause instanceof EgressRefusal) return cause;
  if (signal.aborted)
    return new EgressTransportError('timeout', 'The request timed out or was cancelled.');
  const code = (error as { code?: unknown } | null)?.code;
  return new EgressTransportError(
    'connection',
    `The connection failed${typeof code === 'string' ? ` (${code})` : ''}.`,
    typeof code === 'string' ? code : null,
  );
}
