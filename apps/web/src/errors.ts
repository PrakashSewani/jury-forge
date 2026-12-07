// The error taxonomy of the UI (v1-ui spec: "Human error copy from the shared taxonomy; no machine codes").
// The API answers problem+json with a stable `code`; this turns a problem into words for a person and says
// what they can do about it. A code never reaches the screen, and the server's `detail` is shown only for a
// 4xx (those are written to be read) and never for a 5xx (those may name internals).

import { PROVIDER_PROBLEMS } from './provider-errors.ts';

export interface Problem {
  /** The HTTP status; 0 when the request never got an answer. */
  status: number;
  /** The API's stable machine code, or 'network' / 'unreadable' for failures that never reached it. */
  code: string;
  /** The server's sentence, when it sent one. */
  detail?: string | undefined;
  /** Seconds, from `Retry-After`. */
  retryAfter?: number | undefined;
  /** The problem's own extra fields (the API adds a few to some problems, for a page to word); never shown as they are. */
  extra?: Record<string, unknown> | undefined;
}

export type ProblemAction = 'sign_in' | 'retry' | 'reauthenticate' | 'go_back' | 'none';

export interface ProblemCopy {
  title: string;
  body: string;
  action: ProblemAction;
}

const KNOWN: Record<string, ProblemCopy> = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_PROBLEMS).map(([code, p]): [string, ProblemCopy] => [
      code,
      { title: p.title, body: p.body, action: p.retry ? 'retry' : 'none' },
    ]),
  ),
  not_signed_in: {
    title: 'You are signed out',
    body: 'Sign in with GitHub to continue.',
    action: 'sign_in',
  },
  not_owner: {
    title: 'Only the owner can do this',
    body: 'Ask the owner of this instance, or sign in as the owner.',
    action: 'none',
  },
  reauth_required: {
    title: 'Confirm it is you',
    body: 'This change needs a fresh sign-in with GitHub from the last few minutes.',
    action: 'reauthenticate',
  },
  csrf_failed: {
    title: 'This page is out of date',
    body: 'Reload the page and try again.',
    action: 'retry',
  },
  invalid_request: {
    title: 'Check what you entered',
    body: 'Something in the form is not valid.',
    action: 'none',
  },
  provider_not_found: {
    title: 'That provider is gone',
    body: 'It may have been removed. Go back to the list.',
    action: 'go_back',
  },
  finding_not_found: {
    title: 'That finding is gone',
    body: 'It may belong to a session that was removed.',
    action: 'go_back',
  },
  network: {
    title: 'Cannot reach Jury Forge',
    body: 'Check your connection, and that the instance is running, then try again.',
    action: 'retry',
  },
  unreadable: {
    title: 'The answer was not readable',
    body: 'Try again; if it repeats, the instance may need an update.',
    action: 'retry',
  },
};

const BY_STATUS: { from: number; copy: ProblemCopy }[] = [
  {
    from: 500,
    copy: {
      title: 'Something went wrong on the server',
      body: 'Nothing you did caused this. Try again in a moment.',
      action: 'retry',
    },
  },
  {
    from: 429,
    copy: {
      title: 'Too many requests',
      body: 'Wait a moment, then try again.',
      action: 'retry',
    },
  },
  {
    from: 404,
    copy: { title: 'Not found', body: 'There is nothing at this address.', action: 'go_back' },
  },
  {
    from: 403,
    copy: {
      title: 'Not allowed',
      body: 'You do not have access to this.',
      action: 'none',
    },
  },
  {
    from: 401,
    copy: {
      title: 'You are signed out',
      body: 'Sign in with GitHub to continue.',
      action: 'sign_in',
    },
  },
  {
    from: 400,
    copy: { title: 'That request was not valid', body: 'Check it and try again.', action: 'none' },
  },
];

const FALLBACK: ProblemCopy = {
  title: 'Something went wrong',
  body: 'Try again; if it repeats, check the instance’s logs.',
  action: 'retry',
};

/** A sentence from the server is shown only if it reads as a sentence: no machine code leaks through it. */
const looksLikeCode = (text: string): boolean => /\b[a-z]+(?:_[a-z0-9]+)+\b/.test(text);

export function describeProblem(problem: Problem): ProblemCopy {
  const status = problem.status;
  // An answer that could not be read is a fault in the answer only when the request itself succeeded.
  const known = problem.code === 'unreadable' && status >= 400 ? undefined : KNOWN[problem.code];
  const byStatus =
    // The smallest threshold at or below the status that is a client or server class.
    status >= 500
      ? BY_STATUS[0]?.copy
      : [...BY_STATUS.slice(1)].find((entry) => status === entry.from)?.copy;
  const base: ProblemCopy =
    known ??
    byStatus ??
    (status >= 400 && status < 500 ? (BY_STATUS[5]?.copy as ProblemCopy) : FALLBACK);
  const detail = problem.detail?.trim();
  const showDetail =
    detail !== undefined &&
    detail !== '' &&
    status >= 400 &&
    status < 500 &&
    known === undefined &&
    !looksLikeCode(detail);
  const wait =
    status === 429 && problem.retryAfter !== undefined && problem.retryAfter > 0
      ? ` Try again in ${waitText(problem.retryAfter)}.`
      : '';
  return {
    title: base.title,
    body: `${showDetail ? detail : base.body}${wait}`,
    action: base.action,
  };
}

function waitText(seconds: number): string {
  if (seconds < 90) return `${Math.ceil(seconds)} seconds`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

const STANDARD_FIELDS = new Set(['type', 'title', 'status', 'code', 'detail']);

/** What the API's problem+json body holds, read defensively: anything else is an unreadable answer. */
export function problemFrom(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
): Problem {
  const record =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const code = typeof record?.['code'] === 'string' ? record['code'] : 'unreadable';
  const detail = typeof record?.['detail'] === 'string' ? record['detail'] : undefined;
  const retry =
    retryAfterHeader === null || retryAfterHeader === undefined ? NaN : Number(retryAfterHeader);
  const extra =
    record === null
      ? {}
      : Object.fromEntries(Object.entries(record).filter(([key]) => !STANDARD_FIELDS.has(key)));
  return {
    status,
    code: record === null ? 'unreadable' : code,
    ...(Object.keys(extra).length === 0 ? {} : { extra }),
    ...(detail === undefined ? {} : { detail }),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: retry } : {}),
  };
}
