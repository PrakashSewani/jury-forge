// GitHub's failures as the port's `ForgeError`. Only the status, two rate-limit headers, and the class
// of a transport error are read: GitHub's message and body are not copied anywhere (they can echo a
// request, and a request can hold a token).

import { ForgeError, type ForgeErrorCode } from '@jury-forge/contracts';

interface RequestErrorLike {
  status?: unknown;
  response?: { headers?: Record<string, string | undefined> };
  cause?: unknown;
  message?: unknown;
}

const MESSAGES: Record<ForgeErrorCode, string> = {
  not_found: 'The host has no such resource, or this installation cannot see it.',
  unauthorized: 'The host refused the installation token.',
  forbidden: 'The host refused the request.',
  rate_limited: 'The host is rate limiting this installation.',
  validation: 'The host did not accept the request.',
  conflict: 'The host reports a conflict.',
  too_large: 'The answer is larger than this product reads.',
  unavailable: 'The host could not be reached or reported an error.',
};

export function forgeError(
  code: ForgeErrorCode,
  status: number | null = null,
  retryAfterSeconds: number | null = null,
): ForgeError {
  return new ForgeError(code, MESSAGES[code], { status, retryAfterSeconds });
}

/** Seconds until a retry, from `Retry-After` or the rate-limit reset time; null when neither is sent. */
function retryAfter(
  headers: Record<string, string | undefined> | undefined,
  nowMs: number,
): number | null {
  const direct = Number(headers?.['retry-after']);
  if (Number.isFinite(direct) && direct >= 0) return Math.min(Math.ceil(direct), 3600);
  const reset = Number(headers?.['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0)
    return Math.min(Math.max(0, Math.ceil(reset - nowMs / 1000)), 3600);
  return null;
}

export function toForgeError(error: unknown, nowMs: number = Date.now()): ForgeError {
  if (error instanceof ForgeError) return error;
  const e = error as RequestErrorLike | null;
  const status = typeof e?.status === 'number' ? e.status : null;
  const headers = e?.response?.headers;
  if (status === null || status >= 500) {
    // Octokit wraps a failed fetch in a 500; the egress module's own errors are the cause.
    const cause = (e?.cause ?? error) as { name?: string; code?: string } | null;
    if (cause?.name === 'EgressRefusal') return forgeError('forbidden', null);
    if (cause?.name === 'EgressTransportError' && cause.code === 'too_large')
      return forgeError('too_large', null);
    return forgeError('unavailable', status);
  }
  switch (status) {
    case 401:
      return forgeError('unauthorized', status);
    case 403: {
      const limited =
        headers?.['retry-after'] !== undefined ||
        headers?.['x-ratelimit-remaining'] === '0' ||
        /rate limit|abuse/i.test(String(e?.message ?? ''));
      return limited
        ? forgeError('rate_limited', status, retryAfter(headers, nowMs))
        : forgeError('forbidden', status);
    }
    case 404:
      return forgeError('not_found', status);
    case 406:
    case 413:
      return forgeError('too_large', status);
    case 409:
      return forgeError('conflict', status);
    case 422:
      return forgeError('validation', status);
    case 429:
      return forgeError('rate_limited', status, retryAfter(headers, nowMs));
    default:
      return forgeError('validation', status);
  }
}
