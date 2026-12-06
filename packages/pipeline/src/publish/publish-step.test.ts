import {
  type ForgeAdapter,
  ForgeError,
  type JobJson,
  type PublishedReview,
  type PublishRecorder,
  type RecordInput,
  type ReviewInput,
} from '@jury-forge/contracts';
import { StepFailure } from '@jury-forge/domain';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../run-turn.ts';
import { createPublishStep, type PublishTarget } from './publish-step.ts';

const HEAD = 'a'.repeat(40);
const turn = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 's1',
  generation: 0,
  status: 'running' as const,
};
const target: PublishTarget = {
  repo: { installationId: 11, owner: 'acme', name: 'orders' },
  prNumber: 7,
  reviewerName: 'Correctness',
  sessionUrl: 'https://jury.example.com/sessions/s1',
};
const row = (index: number, over: Record<string, unknown> = {}) => ({
  index,
  fingerprint: `fp-${index}`,
  anchor_hash: `ah-${index}`,
  path: `src/f${index}.ts`,
  line: 10 + index,
  start_line: null,
  severity: 'high',
  category: 'correctness',
  title: `Finding ${index}`,
  body: 'Wrong.',
  evidence: 'const a = b;',
  confidence: 0.8,
  suggestion: null,
  ...over,
});

function outputs(
  over: {
    grounded?: unknown[];
    plan?: Record<string, unknown>;
    fetch?: Record<string, unknown>;
    skip?: string;
  } = {},
): Map<string, JobJson> {
  const m = new Map<string, JobJson>([
    [
      'fetch',
      {
        pr: { head_sha: HEAD },
        instructions: { note: null },
        config: { note: null, values: { review: {} } },
        ...over.fetch,
      } as JobJson,
    ],
    [
      'plan',
      {
        manifest: [
          {
            path: 'src/f0.ts',
            state: 'reviewed',
            reason: null,
            language: 'typescript',
            additions: 3,
            deletions: 1,
            tokens: 40,
          },
          {
            path: 'big.ts',
            state: 'summarised',
            reason: 'over_budget',
            language: 'typescript',
            additions: 900,
            deletions: 0,
            tokens: 9000,
          },
        ],
        coverage_line: 'Reviewed all 1 reviewable changed files.',
        clean_wording: 'no_issues_found',
        coverage: { partial: false },
        ...over.plan,
      } as JobJson,
    ],
    ['prompt', { reviewer: { slug: 'correctness', version_id: 'v1' } }],
    ['juror', { summary: 'Two things.', prompt_sha256: 'f'.repeat(64) }],
    [
      'ground',
      {
        grounded: over.grounded ?? [row(0), row(1)],
        suppressed: [],
        counts: { grounded: 2 },
      } as JobJson,
    ],
  ]);
  if (over.skip) m.delete(over.skip);
  return m;
}

interface Fake {
  reviews: ReviewInput[];
  finds: number;
  recorded: RecordInput[];
  forge: ForgeAdapter;
  recorder: PublishRecorder;
}
function fake(
  over: {
    head?: string;
    state?: 'open' | 'closed';
    existing?: PublishedReview | null;
    reject?: (input: ReviewInput) => ForgeError | null;
    get?: () => Error | null;
    recordError?: Error;
  } = {},
): Fake {
  const f: Fake = {
    reviews: [],
    finds: 0,
    recorded: [],
    forge: null as never,
    recorder: null as never,
  };
  f.forge = {
    async getPullRequest() {
      const e = over.get?.();
      if (e) throw e;
      return { headSha: over.head ?? HEAD, state: over.state ?? 'open' } as never;
    },
    async findReviewByExternalId() {
      f.finds += 1;
      return over.existing ?? null;
    },
    async createReview(_ref: unknown, input: ReviewInput) {
      const e = over.reject?.(input);
      if (e) throw e;
      f.reviews.push(input);
      return {
        id: 900,
        url: 'https://github.example/pr/7#review-900',
        commentIds: input.comments.map((_c, i) => 5000 + i),
      };
    },
  } as unknown as ForgeAdapter;
  f.recorder = {
    async record(_org, input) {
      if (over.recordError) throw over.recordError;
      f.recorded.push(input);
    },
  };
  return f;
}

// biome-ignore lint/suspicious/noExplicitAny: a stored step output, read field by field
type StepOutput = Record<string, any>;

const run = async (f: Fake, o: Map<string, JobJson>, t: PublishTarget | null = target) => {
  const step = createPublishStep({
    forge: f.forge,
    recorder: f.recorder,
    loadTarget: async () => t,
  });
  const ctx: StepContext = { turn, outputs: o, signal: new AbortController().signal, attempt: 1 };
  return (await step.run(step.input(ctx), ctx)).output as StepOutput;
};

describe('the publish step', () => {
  it('posts one comment review for the head commit, with the findings inline and the turn’s own id', async () => {
    const f = fake();
    const out = await run(f, outputs());
    expect(f.reviews).toHaveLength(1);
    const [review] = f.reviews as [ReviewInput];
    expect(review.headSha).toBe(HEAD);
    expect(review.externalId).toBe('turn:turn-1');
    expect(review.body.startsWith('**2 findings.**')).toBe(true);
    expect(review.comments.map((c) => [c.path, c.line])).toEqual([
      ['src/f0.ts', 10],
      ['src/f1.ts', 11],
    ]);
    expect(review.comments[0]?.body).toContain('<!-- jury-forge-finding:fp-0 -->');
    expect('fingerprint' in (review.comments[0] ?? {})).toBe(false);
    expect(out['review']).toEqual({ id: 900, url: 'https://github.example/pr/7#review-900' });
    expect(out['counts']).toEqual({
      findings: 2,
      inline: 2,
      overflow: 0,
      suppressed: 0,
      blocking: 0,
      advisory: 2,
    });
    expect(out['already_published']).toBe(false);
    expect(out['degraded']).toBe(false);
    expect(out['comments']).toEqual([
      { fingerprint: 'fp-0', comment_id: 5000, path: 'src/f0.ts', line: 10 },
      { fingerprint: 'fp-1', comment_id: 5001, path: 'src/f1.ts', line: 11 },
    ]);
  });

  it('records the findings with their comment ids, and the manifest, once', async () => {
    const f = fake();
    await run(f, outputs());
    expect(f.recorded).toHaveLength(1);
    expect(f.recorded[0]).toMatchObject({
      turnId: 'turn-1',
      sessionId: 's1',
      reviewerVersionId: 'v1',
    });
    expect(f.recorded[0]?.findings.map((x) => [x.fingerprint, x.commentId])).toEqual([
      ['fp-0', 5000],
      ['fp-1', 5001],
    ]);
    expect(f.recorded[0]?.manifest.map((m) => [m.path, m.state])).toEqual([
      ['src/f0.ts', 'reviewed'],
      ['big.ts', 'summarised'],
    ]);
  });

  it('is safe to run twice: a review already on the pull request is not posted again, and the rows are still recorded', async () => {
    const existing: PublishedReview = { id: 900, url: 'u', commentIds: [5000, 5001] };
    const f = fake({ existing });
    const out = await run(f, outputs());
    expect(f.reviews).toEqual([]);
    expect(out['already_published']).toBe(true);
    expect(out['review']).toMatchObject({ id: 900 });
    expect(f.recorded).toHaveLength(1);
    // Its comments are matched to the findings by their order.
    expect(f.recorded[0]?.findings.map((x) => x.commentId)).toEqual([5000, 5001]);
  });

  it('posts nothing about commits that are no longer the pull request’s, or a pull request that has closed', async () => {
    const moved = fake({ head: 'b'.repeat(40) });
    await expect(run(moved, outputs())).rejects.toMatchObject({
      kind: 'terminal',
      reason: 'head_moved',
    });
    expect(moved.reviews).toEqual([]);
    expect(moved.recorded).toEqual([]);
    await expect(run(fake({ state: 'closed' }), outputs())).rejects.toMatchObject({
      reason: 'pr_closed',
    });
  });

  it('posts without inline comments, and says so, when the host refuses them: every finding is in the body', async () => {
    const f = fake({
      reject: (input) =>
        input.comments.length > 0 ? new ForgeError('validation', 'x', { status: 422 }) : null,
    });
    const out = await run(f, outputs());
    expect(f.reviews).toHaveLength(1);
    const [review] = f.reviews as [ReviewInput];
    expect(review.comments).toEqual([]);
    expect(review.body).toContain(
      'GitHub did not accept the inline comments, so every finding is listed above instead.',
    );
    expect(review.body).toContain('2 more findings');
    expect(review.body).toContain('Finding 0');
    expect(out['degraded']).toBe(true);
    expect(out['counts']).toMatchObject({ findings: 2, inline: 0, overflow: 2 });
    expect(f.recorded[0]?.findings.every((x) => x.commentId === null)).toBe(true);
  });

  it('gives up with a plain failure when even the review without comments is refused', async () => {
    const f = fake({ reject: () => new ForgeError('validation', 'x', { status: 422 }) });
    await expect(run(f, outputs())).rejects.toMatchObject({
      kind: 'terminal',
      reason: 'forge_rejected',
    });
    expect(f.recorded).toEqual([]);
  });

  it('opens with partial coverage when the review was partial, and honours a repository’s lower cap', async () => {
    const f = fake();
    await run(
      f,
      outputs({
        grounded: [row(0), row(1), row(2)],
        plan: {
          coverage: { partial: true },
          coverage_line:
            'Partial coverage: reviewed 1 of 4 changed files; 3 not reviewed (see the list).',
          clean_wording: 'no_issues_in_reviewed_files',
        },
        fetch: { config: { note: null, values: { review: { max_inline_comments: 1 } } } },
      }),
    );
    const [review] = f.reviews as [ReviewInput];
    expect(review.body.split('\n')[0]).toBe(
      '**Partial coverage: reviewed 1 of 4 changed files; 3 not reviewed (see the list).**',
    );
    expect(review.comments).toHaveLength(1);
    expect(review.body).toContain('2 more findings (ranked)');
  });

  it.each([
    [new ForgeError('unavailable', 'x'), 'transient', 'forge_unavailable'],
    [
      new ForgeError('rate_limited', 'x', { retryAfterSeconds: 9 }),
      'transient',
      'forge_unavailable',
    ],
    [new ForgeError('unauthorized', 'x'), 'terminal', 'forge_access'],
    [new ForgeError('forbidden', 'x'), 'terminal', 'forge_access'],
    [new ForgeError('not_found', 'x'), 'terminal', 'pr_not_found'],
  ])(
    'a host failure (%s) is a %s failure with the reason %s, and records nothing',
    async (error, kind, reason) => {
      const f = fake({ get: () => error });
      const thrown = await run(f, outputs()).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(StepFailure);
      expect(thrown).toMatchObject({ kind, reason });
      expect(f.recorded).toEqual([]);
    },
  );

  it('lets a failure to record the findings fail the step, so a retry records them (the review is found again)', async () => {
    const f = fake({ recordError: new Error('database down') });
    await expect(run(f, outputs())).rejects.toThrow('database down');
    expect(f.reviews).toHaveLength(1);
  });

  it('fails terminally without what it needs, or without a pull request', async () => {
    await expect(run(fake(), outputs({ skip: 'ground' }))).rejects.toMatchObject({
      reason: 'publish_without_ground',
    });
    await expect(run(fake(), outputs(), null)).rejects.toMatchObject({ reason: 'pr_not_found' });
  });

  it('keys its input by the turn, the prompt, and what was grounded', () => {
    const step = createPublishStep({
      forge: fake().forge,
      recorder: fake().recorder,
      loadTarget: async () => null,
    });
    const ctx: StepContext = {
      turn,
      outputs: outputs(),
      signal: new AbortController().signal,
      attempt: 1,
    };
    expect(step.name).toBe('publish');
    expect(step.input(ctx)).toEqual({
      turn_id: 'turn-1',
      prompt_sha256: 'f'.repeat(64),
      ground: { grounded: 2 },
    });
  });
});
