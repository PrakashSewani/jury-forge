// The API client. Same origin, the session cookie, JSON. A failure becomes a `Problem` (errors.ts) and is thrown
// as an `ApiError`, so a screen asks `describeProblem` for words and never prints a code.

import { type Problem, problemFrom } from './errors.ts';

export class ApiError extends Error {
  override name = 'ApiError';
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(`request failed (${problem.status})`);
    this.problem = problem;
  }
}

let csrf: string | null = null;
/** The session's CSRF token, kept in memory only; a change sends it as `x-csrf-token`. */
export const setCsrf = (token: string | null): void => {
  csrf = token;
};

export async function api<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  const method = init.method ?? 'GET';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json, application/problem+json',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method !== 'GET' && csrf !== null ? { 'x-csrf-token': csrf } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch {
    throw new ApiError({ status: 0, code: 'network' });
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    throw new ApiError(problemFrom(response.status, body, response.headers.get('retry-after')));
  }
  return body as T;
}
