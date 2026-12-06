// A `fetch` for the AI SDK that goes through the egress module (technical-approach §3.11): the SDK
// builds the requests, and every one still passes the allowlist, the address rule, the size cap, and
// the time cap. It never follows a redirect, and it never sees a socket of its own.

import type { Egress } from '../egress/index.ts';

export interface EgressFetchLimits {
  timeoutMs: number;
  maxBytes: number;
}

export function egressFetch(egress: Egress, limits: EgressFetchLimits): typeof fetch {
  return (async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach(
      (value, name) => {
        headers[name] = value;
      },
    );
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== 'string') {
      throw new TypeError('The probe sends JSON text bodies only.');
    }
    const answer = await egress.request(url, {
      method: (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST',
      headers,
      ...(typeof body === 'string' ? { body } : {}),
      timeoutMs: limits.timeoutMs,
      maxBytes: limits.maxBytes,
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
    }
    // 204 and 304 may not carry a body in a Response.
    const noBody = answer.status === 204 || answer.status === 304;
    return new Response(noBody ? null : new Uint8Array(answer.body), {
      status: answer.status,
      headers: responseHeaders,
    });
  }) as typeof fetch;
}
