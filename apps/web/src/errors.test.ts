import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { describeProblem, problemFrom } from './errors.ts';

describe('describeProblem', () => {
  it('says what to do about the problems an operator meets, in words', () => {
    expect(describeProblem({ status: 401, code: 'not_signed_in' })).toMatchObject({
      action: 'sign_in',
    });
    expect(describeProblem({ status: 403, code: 'not_owner' }).title).toBe(
      'Only the owner can do this',
    );
    expect(describeProblem({ status: 403, code: 'reauth_required' }).action).toBe('reauthenticate');
    expect(describeProblem({ status: 403, code: 'csrf_failed' }).action).toBe('retry');
    expect(describeProblem({ status: 0, code: 'network' }).action).toBe('retry');
  });

  it('falls back by status for a code it does not know', () => {
    expect(describeProblem({ status: 404, code: 'whatever_new' }).title).toBe('Not found');
    expect(describeProblem({ status: 503, code: 'whatever_new' }).title).toBe(
      'Something went wrong on the server',
    );
    expect(describeProblem({ status: 422, code: 'whatever_new' }).title).toBe(
      'That request was not valid',
    );
    expect(describeProblem({ status: 302, code: 'x' }).title).toBe('Something went wrong');
  });

  it('shows the server’s sentence for an unknown client error, and never for a server error', () => {
    expect(
      describeProblem({
        status: 422,
        code: 'unlisted_problem',
        detail: 'The origin must be https://<host>.',
      }).body,
    ).toBe('The origin must be https://<host>.');
    const internals = 'connection to 10.0.0.5:5432 refused';
    expect(describeProblem({ status: 500, code: 'db', detail: internals }).body).not.toContain(
      '10.0.0.5',
    );
    expect(
      describeProblem({ status: 502, code: 'github_refused', detail: 'GitHub said no.' }).body,
    ).not.toContain('GitHub said');
  });

  it('calls an unreadable error answer by its status, not by the unreadable body', () => {
    expect(describeProblem({ status: 502, code: 'unreadable' }).title).toBe(
      'Something went wrong on the server',
    );
    expect(describeProblem({ status: 404, code: 'unreadable' }).title).toBe('Not found');
    expect(describeProblem({ status: 200, code: 'unreadable' }).title).toBe(
      'The answer was not readable',
    );
  });

  it('does not show a sentence that carries a machine code', () => {
    const copy = describeProblem({
      status: 409,
      code: 'x_y',
      detail: 'Failed with provider_name_taken.',
    });
    expect(copy.body).not.toContain('provider_name_taken');
  });

  it('says how long to wait when the server said', () => {
    expect(describeProblem({ status: 429, code: 'rate', retryAfter: 30 }).body).toContain(
      '30 seconds',
    );
    expect(describeProblem({ status: 429, code: 'rate', retryAfter: 600 }).body).toContain(
      '10 minutes',
    );
    expect(describeProblem({ status: 429, code: 'rate' }).body).not.toContain('Try again in');
  });

  it('PROPERTY: no machine code ever reaches the words, whatever the code, status, or sentence', () => {
    const code = fc.stringMatching(/^[a-z]{2,8}(_[a-z0-9]{2,8}){1,3}$/);
    fc.assert(
      fc.property(
        code,
        fc.integer({ min: 0, max: 599 }),
        fc.option(fc.string(), { nil: undefined }),
        (c, status, detail) => {
          const copy = describeProblem({ status, code: c, detail });
          expect(copy.title).not.toContain(c);
          expect(copy.body).not.toContain(c);
          expect(copy.title.length).toBeGreaterThan(0);
          expect(copy.body.length).toBeGreaterThan(0);
        },
      ),
    );
  });
});

describe('problemFrom', () => {
  it('keeps a problem’s extra fields for a page to word, and leaves the standard ones out', () => {
    const problem = problemFrom(409, {
      type: 'about:blank',
      status: 409,
      code: 'reviewer_not_ready',
      detail: 'x',
      fallback: 'none_runnable',
      reviewers: [{ slug: 'c' }],
    });
    expect(problem.extra).toEqual({ fallback: 'none_runnable', reviewers: [{ slug: 'c' }] });
    expect(problemFrom(404, { code: 'x', detail: 'y' }).extra).toBeUndefined();
  });
  it('reads problem+json', () => {
    expect(
      problemFrom(409, {
        code: 'provider_name_taken',
        detail: 'A provider already has this name.',
      }),
    ).toEqual({
      status: 409,
      code: 'provider_name_taken',
      detail: 'A provider already has this name.',
    });
  });
  it('reads a Retry-After in seconds and ignores nonsense', () => {
    expect(problemFrom(429, { code: 'r' }, '30').retryAfter).toBe(30);
    expect(problemFrom(429, { code: 'r' }, 'soon').retryAfter).toBeUndefined();
    expect(problemFrom(429, { code: 'r' }, '-5').retryAfter).toBeUndefined();
  });
  it('calls anything that is not an object unreadable', () => {
    for (const body of [null, 'text', 42, ['x'], undefined]) {
      expect(problemFrom(500, body).code).toBe('unreadable');
    }
    expect(problemFrom(500, { detail: 'x' }).code).toBe('unreadable');
  });
});

describe('the provider failures', () => {
  it('turns every provider code into words, with a retry only where trying again can help', () => {
    expect(
      describeProblem({ status: 422, code: 'provider_auth_failed', detail: 'HTTP 401 from api.x' }),
    ).toMatchObject({
      title: 'The provider refused the key',
      action: 'none',
    });
    expect(describeProblem({ status: 502, code: 'provider_unreachable' }).action).toBe('retry');
    expect(describeProblem({ status: 409, code: 'provider_name_taken' }).title).toBe(
      'That name is taken',
    );
    // The server's own sentence about it is not shown: the words above are.
    expect(
      describeProblem({ status: 422, code: 'provider_auth_failed', detail: 'HTTP 401 from api.x' })
        .body,
    ).not.toContain('api.x');
  });
});
