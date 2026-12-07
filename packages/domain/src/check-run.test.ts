import { describe, expect, it } from 'vitest';
import {
  CHECK_NAME,
  type CheckPhase,
  checkRunView,
  failureText,
  progressComment,
  progressMarker,
  REVIEW_ACTION_IDENTIFIER,
} from './check-run.ts';
import type { Fallback } from './router.ts';
import { REVIEW_ACTION } from './webhook.ts';

const FALLBACKS: Fallback[] = ['no_bindings', 'required_unavailable', 'none_runnable'];
const REASONS = [
  'provider_auth_failed',
  'provider_rate_limited',
  'provider_provider_unavailable',
  'provider_timeout',
  'provider_provider_rejected',
  'provider_egress_refused',
  'provider_finish_length',
  'provider_invalid_output',
  'provider_no_output',
  'provider_over_input_cap',
  'provider_queue_timeout',
  'stuck',
  'verifier_unavailable',
  'something_nobody_defined',
];
const ALL: CheckPhase[] = [
  { phase: 'queued', actor: 'octocat' },
  { phase: 'started' },
  { phase: 'routed', reviewers: ['Security', 'Correctness'], files: 6 },
  { phase: 'running', done: 2, total: 3, findings: 3 },
  { phase: 'publishing' },
  { phase: 'done', blocking: 1, advisory: 2, findings: 3, seconds: 45 },
  ...FALLBACKS.map((fallback) => ({ phase: 'fallback', fallback }) as const),
  ...REASONS.map((reason) => ({ phase: 'failed', reason }) as const),
  { phase: 'cancelled', by: 'label_removed' },
  { phase: 'cancelled', by: 'pr_merged' },
  { phase: 'cancelled', by: 'user', actor: 'maint' },
];

describe('the Check Run at each phase (§1)', () => {
  it('follows the spec’s table', () => {
    expect(checkRunView({ phase: 'queued', actor: 'octocat' })).toEqual({
      status: 'queued',
      title: 'Jury Forge: queued',
      summary: 'Review requested by octocat · mode: pr-review',
      actions: [
        { identifier: 'review', label: 'PR review', description: 'Review this pull request' },
      ],
    });
    expect(checkRunView({ phase: 'started' })).toMatchObject({
      status: 'in_progress',
      title: 'Jury Forge: reviewing',
      summary: 'Routing the jury…',
      actions: [],
    });
    expect(
      checkRunView({ phase: 'routed', reviewers: ['Security', 'Correctness', 'Tests'], files: 6 })
        .summary,
    ).toBe('3 reviewers: Security, Correctness, Tests · 6 files');
    expect(checkRunView({ phase: 'routed', reviewers: ['Correctness'], files: null }).summary).toBe(
      '1 reviewer: Correctness',
    );
    expect(checkRunView({ phase: 'running', done: 2, total: 3, findings: 3 }).summary).toBe(
      '2 of 3 reviewers done · 3 findings so far',
    );
    expect(checkRunView({ phase: 'publishing' })).toMatchObject({
      title: 'Jury Forge: publishing',
      summary: 'Grounding and posting the review…',
    });
    expect(
      checkRunView({ phase: 'done', blocking: 1, advisory: 2, findings: 3, seconds: 45 }),
    ).toMatchObject({
      status: 'completed',
      conclusion: 'neutral',
      title: 'Jury Forge: review posted',
      summary: '1 blocking, 2 advisory · 3 findings · 45 s',
    });
    expect(checkRunView({ phase: 'cancelled', by: 'label_removed' })).toMatchObject({
      status: 'completed',
      conclusion: 'cancelled',
      title: 'Jury Forge: cancelled',
    });
  });

  it('a configuration fallback is action_required with the remedy, for each fallback', () => {
    for (const fallback of FALLBACKS) {
      const view = checkRunView({ phase: 'fallback', fallback });
      expect(view).toMatchObject({
        status: 'completed',
        conclusion: 'action_required',
        title: 'Jury Forge: configuration needed',
      });
      // It says where to fix it (the pages that exist), never a page or a step that does not.
      expect(view.summary).toMatch(/Reviewer page/);
      expect(view.summary).not.toMatch(/Settings|[Bb]ind/);
    }
  });

  it('a failure is neutral in the MVP, never red, with the typed reason and the next action', () => {
    for (const reason of REASONS) {
      const view = checkRunView({ phase: 'failed', reason });
      expect(view).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        title: 'Jury Forge: review failed',
      });
      expect(view.summary.length).toBeGreaterThan(20);
    }
  });

  it('is never failure or success: the merge gate is v1', () => {
    for (const phase of ALL)
      expect(['neutral', 'action_required', 'cancelled', undefined]).toContain(
        checkRunView(phase).conclusion,
      );
  });

  it('a completed view always has a conclusion and a running one never does', () => {
    for (const phase of ALL) {
      const view = checkRunView(phase);
      expect(view.status === 'completed').toBe(view.conclusion !== undefined);
    }
  });

  it('never prints a machine code in a title or a summary', () => {
    for (const phase of ALL) {
      const view = checkRunView(phase);
      for (const text of [view.title, view.summary]) {
        expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
        expect(text).not.toMatch(/provider_|StepFailure|undefined|null|\[object/);
      }
    }
  });

  it('offers the review action only where a review can be requested, under the identifier the webhook reads', () => {
    expect(REVIEW_ACTION_IDENTIFIER).toBe(REVIEW_ACTION);
    for (const phase of ALL) {
      const view = checkRunView(phase);
      const offers = view.actions.length > 0;
      expect(offers).toBe(['queued', 'done', 'fallback', 'failed'].includes(phase.phase));
    }
    expect(CHECK_NAME).toBe('Jury Forge');
  });

  it('is deterministic: the same phase gives the same words', () => {
    for (const phase of ALL)
      expect(checkRunView(phase)).toEqual(checkRunView(structuredClone(phase)));
  });

  it('an unknown reason gets the generic text, not the code', () => {
    expect(failureText('something_nobody_defined')).toEqual({
      what: 'The review could not finish.',
      remedy: 'Open the session for details, then request the review again.',
    });
  });
});

describe('the progress comment (§3)', () => {
  const links = {
    session: 'https://jury.example.com/sessions/s1',
    review: 'https://github.example/acme/orders/pull/7#pullrequestreview-9',
  };

  it('carries the hidden marker first, so it can be found and edited', () => {
    expect(progressMarker('s1', 0)).toBe('<!-- jury-forge-progress: s1:0 -->');
    for (const phase of ALL) {
      const body = progressComment('s1', 0, phase, links);
      if (body !== null) expect(body.startsWith('<!-- jury-forge-progress: s1:0 -->\n')).toBe(true);
    }
  });

  it('shows only start and completion: no still-working edits', () => {
    expect(
      progressComment('s1', 0, { phase: 'running', done: 1, total: 3, findings: 0 }, links),
    ).toBeNull();
    expect(progressComment('s1', 0, { phase: 'publishing' }, links)).toBeNull();
    expect(
      progressComment('s1', 0, { phase: 'queued', actor: 'octocat' }, links, '14:02 UTC'),
    ).toContain('Started: 14:02 UTC');
  });

  it('becomes the posted message with the review link, and the failure with its remedy', () => {
    const done = progressComment(
      's1',
      0,
      { phase: 'done', blocking: 1, advisory: 2, findings: 3, seconds: 45 },
      links,
    );
    expect(done).toContain('## Jury Forge review posted');
    expect(done).toContain('1 blocking, 2 advisory · 3 findings · 45 s');
    expect(done).toContain(`Read the review: ${links.review}`);
    expect(done).toContain(`Session detail: ${links.session}`);
    expect(
      progressComment('s1', 0, { phase: 'failed', reason: 'provider_auth_failed' }, links),
    ).toContain('Check the provider key');
  });

  it('works without a session link (no origin yet) and never prints a machine code', () => {
    for (const phase of ALL) {
      const body = progressComment('s1', 0, phase, { session: null });
      if (body === null) continue;
      expect(body).not.toMatch(/Session detail/);
      expect(body.replace(/<!--.*?-->/g, '')).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    }
  });
});
