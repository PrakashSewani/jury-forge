import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type RouteCandidate, routeReviewers, unavailableReason } from './router.ts';

const ok = (over: Partial<RouteCandidate> = {}): RouteCandidate => ({
  reviewerId: 'r1',
  slug: 'correctness',
  name: 'Correctness',
  selection: 'required',
  bindingEnabled: true,
  reviewerStatus: 'active',
  versionId: 'v1',
  model: { ok: true },
  budgetBlocked: false,
  ...over,
});

describe('routeReviewers', () => {
  it('runs a bound, available reviewer', () => {
    const result = routeReviewers([ok()]);
    expect(result).toMatchObject({ outcome: 'run' });
    expect(result.entries).toEqual([
      {
        reviewerId: 'r1',
        slug: 'correctness',
        name: 'Correctness',
        selection: 'required',
        decision: 'run',
        reason: null,
        versionId: 'v1',
      },
    ]);
  });

  it('is a configuration fallback with no turn when nothing is bound, never a clean review', () => {
    expect(routeReviewers([])).toEqual({
      outcome: 'fallback',
      fallback: 'no_bindings',
      entries: [],
    });
    const disabled = routeReviewers([ok({ bindingEnabled: false })]);
    expect(disabled).toMatchObject({ outcome: 'fallback', fallback: 'no_bindings' });
    expect(disabled.entries[0]).toMatchObject({ decision: 'skip', reason: 'binding_disabled' });
  });

  it.each([
    ['archived', ok({ reviewerStatus: 'archived' }), 'reviewer_archived'],
    ['misconfigured', ok({ reviewerStatus: 'configuration_error' }), 'reviewer_misconfigured'],
    ['no active version', ok({ versionId: null }), 'no_active_version'],
    ['no model', ok({ model: { ok: false, reason: 'no_model' } }), 'no_model'],
    [
      'model removed',
      ok({ model: { ok: false, reason: 'model_unavailable' } }),
      'model_unavailable',
    ],
    [
      'provider down',
      ok({ model: { ok: false, reason: 'provider_unavailable' } }),
      'provider_unavailable',
    ],
    ['never probed', ok({ model: { ok: false, reason: 'probe_missing' } }), 'probe_missing'],
    ['budget used up', ok({ budgetBlocked: true }), 'budget_exhausted'],
  ] as const)('an unavailable required reviewer (%s) means no review', (_n, candidate, reason) => {
    const result = routeReviewers([candidate]);
    expect(result).toMatchObject({ outcome: 'fallback', fallback: 'required_unavailable' });
    expect(result.entries[0]).toMatchObject({ decision: 'skip', reason });
  });

  it('a required reviewer that cannot run blocks a default one that could, and says so', () => {
    const result = routeReviewers([
      ok({ reviewerId: 'a', slug: 'security', selection: 'required', versionId: null }),
      ok({ reviewerId: 'b', slug: 'style', selection: 'default' }),
    ]);
    expect(result).toMatchObject({ outcome: 'fallback', fallback: 'required_unavailable' });
    expect(result.entries.map((e) => [e.slug, e.decision, e.reason])).toEqual([
      ['security', 'skip', 'no_active_version'],
      ['style', 'skip', 'blocked_by_required'],
    ]);
    expect(result.entries.every((e) => e.versionId === null)).toBe(true);
  });

  it('runs the available ones and says why the unavailable default one did not run', () => {
    const result = routeReviewers([
      ok({ reviewerId: 'b', slug: 'style', selection: 'default', budgetBlocked: true }),
      ok({ reviewerId: 'a', slug: 'correctness', selection: 'required' }),
      ok({ reviewerId: 'c', slug: 'docs', selection: 'default' }),
    ]);
    expect(result.outcome).toBe('run');
    expect(result.entries.map((e) => [e.slug, e.decision, e.reason])).toEqual([
      ['correctness', 'run', null],
      ['docs', 'run', null],
      ['style', 'skip', 'budget_exhausted'],
    ]);
  });

  it('falls back when only default reviewers are bound and none can run', () => {
    const result = routeReviewers([ok({ selection: 'default', versionId: null })]);
    expect(result).toMatchObject({ outcome: 'fallback', fallback: 'none_runnable' });
  });

  it('ignores a disabled required binding: it is not bound', () => {
    const result = routeReviewers([
      ok({ reviewerId: 'a', slug: 'security', selection: 'required', bindingEnabled: false }),
      ok({ reviewerId: 'b', slug: 'style', selection: 'default' }),
    ]);
    expect(result.outcome).toBe('run');
    expect(result.entries.find((e) => e.slug === 'security')).toMatchObject({
      decision: 'skip',
      reason: 'binding_disabled',
    });
  });

  it('names the first reason when several apply', () => {
    expect(
      unavailableReason(ok({ reviewerStatus: 'archived', versionId: null, budgetBlocked: true })),
    ).toBe('reviewer_archived');
  });
});

describe('invariants', () => {
  const arbCandidate = fc.record({
    reviewerId: fc.uuid(),
    slug: fc.string({ minLength: 1, maxLength: 6 }),
    name: fc.constant('n'),
    selection: fc.constantFrom('required', 'default') as fc.Arbitrary<'required'>,
    bindingEnabled: fc.boolean(),
    reviewerStatus: fc.constantFrom(
      'active',
      'configuration_error',
      'archived',
    ) as fc.Arbitrary<'active'>,
    versionId: fc.option(fc.uuid(), { nil: null }),
    model: fc.oneof(
      fc.constant({ ok: true as const }),
      fc
        .constantFrom('no_model', 'model_unavailable', 'provider_unavailable', 'probe_missing')
        .map((reason) => ({ ok: false as const, reason: reason as 'no_model' })),
    ),
    budgetBlocked: fc.boolean(),
  });

  it('runs only reviewers that are available, and never runs one when a required bound reviewer cannot', () => {
    fc.assert(
      fc.property(fc.array(arbCandidate, { maxLength: 6 }), (candidates) => {
        const result = routeReviewers(candidates);
        const requiredBlocked = candidates.some(
          (c) => c.bindingEnabled && c.selection === 'required' && unavailableReason(c) !== null,
        );
        const anyBound = candidates.some((c) => c.bindingEnabled);
        if (result.outcome === 'run') {
          expect(anyBound && !requiredBlocked).toBe(true);
          for (const e of result.entries) {
            const c = candidates.find((x) => x.reviewerId === e.reviewerId) as RouteCandidate;
            if (e.decision === 'run') expect(unavailableReason(c)).toBeNull();
          }
          expect(result.entries.some((e) => e.decision === 'run')).toBe(true);
        } else {
          expect(result.entries.every((e) => e.decision === 'skip')).toBe(true);
          if (!anyBound) expect(result.fallback).toBe('no_bindings');
        }
        expect(result.entries).toHaveLength(candidates.length);
      }),
      { numRuns: 1000 },
    );
  });
});
