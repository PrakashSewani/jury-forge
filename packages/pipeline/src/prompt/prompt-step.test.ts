import type { DiffStore, JobJson } from '@jury-forge/contracts';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../run-turn.ts';
import { parseBlocks } from './blocks.ts';
import { assemblePrompt, createPromptStep, type PromptReviewer } from './prompt-step.ts';

const NONCE = 'f'.repeat(32);
const turn = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 's',
  generation: 0,
  status: 'running' as const,
};
const diff = (path: string, add = '+const a = 1;') =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-const a = 0;\n${add}\n`;
const reviewer: PromptReviewer = {
  role: 'correctness',
  slug: 'correctness',
  versionId: 'v1',
  providerModelId: 'pm1',
  operatorNotes: null,
  inputCapTokens: 100_000,
};

function store(text: string | null): DiffStore {
  return {
    maxBytes: 1,
    async put() {
      throw new Error('unused');
    },
    async get() {
      return text === null ? null : new TextEncoder().encode(text);
    },
  };
}
function outputs(
  over: { fetch?: Record<string, unknown>; plan?: Record<string, unknown> } = {},
): Map<string, JobJson> {
  return new Map<string, JobJson>([
    [
      'fetch',
      {
        pr: {
          number: 7,
          title: 'T',
          body: 'B',
          base_ref: 'main',
          head_ref: 'f',
          author: 'octocat',
          from_fork: false,
        },
        diff: { status: 'stored', artefact_id: 'a1' },
        instructions: {
          base_sha: 'b'.repeat(40),
          files: [{ path: 'AGENTS.md', apply_to: null, content: 'Be strict.' }],
          changed_by_pr: [],
        },
        ...over.fetch,
      } as JobJson,
    ],
    [
      'plan',
      {
        order: ['b.ts', 'a.ts'],
        manifest: [
          { path: 'big.ts', state: 'summarised', reason: 'over_budget' },
          { path: 'pnpm-lock.yaml', state: 'excluded', reason: 'generated/lockfile' },
        ],
        reviewable: true,
        fitted_tokens: 100,
        ...over.plan,
      } as JobJson,
    ],
  ]);
}
const ctx = (o: Map<string, JobJson>): StepContext => ({
  turn,
  outputs: o,
  signal: new AbortController().signal,
  attempt: 1,
});

describe('assemblePrompt', () => {
  it('builds the prompt from the stored outputs, reviewed files in the plan’s order, unread files as data', async () => {
    const built = await assemblePrompt(
      ctx(outputs()),
      { diffs: store(diff('a.ts') + diff('b.ts') + diff('c.ts')) },
      reviewer,
      NONCE,
    );
    const { blocks } = parseBlocks(built.messages[0].content, NONCE);
    expect(blocks.map((b) => [b.kind, b.attrs['path'] ?? ''])).toEqual([
      ['pull_request', ''],
      ['not_reviewed', ''],
      ['diff', 'b.ts'],
      ['diff', 'a.ts'],
    ]);
    // Excluded files are not offered to the reviewer at all; only the ones it could have read.
    expect(blocks[1]?.content).toBe('big.ts: summarised (over_budget)');
    expect(built.messages[0].content).toContain('Be strict.');
  });
  it('refuses to send a review of nothing, an unknown role, and a prompt without its plan', async () => {
    await expect(
      assemblePrompt(ctx(outputs({ plan: { reviewable: false } })), { diffs: store('') }, reviewer),
    ).rejects.toMatchObject({ kind: 'terminal', reason: 'nothing_to_review' });
    await expect(
      assemblePrompt(
        ctx(outputs({ fetch: { diff: { status: 'over_cap' } } })),
        { diffs: store('') },
        reviewer,
      ),
    ).rejects.toMatchObject({ reason: 'nothing_to_review' });
    await expect(
      assemblePrompt(ctx(outputs()), { diffs: store(null) }, reviewer),
    ).rejects.toMatchObject({ reason: 'nothing_to_review' });
    await expect(
      assemblePrompt(ctx(outputs()), { diffs: store('x') }, { ...reviewer, role: 'astrology' }),
    ).rejects.toMatchObject({ reason: 'unknown_reviewer_role' });
    await expect(
      assemblePrompt(ctx(new Map()), { diffs: store('x') }, reviewer),
    ).rejects.toMatchObject({ reason: 'prompt_without_plan' });
  });
});

// biome-ignore lint/suspicious/noExplicitAny: a stored step output, read field by field
type StepOutput = Record<string, any>;

describe('the prompt step', () => {
  const run = async (
    reviewerOver: Partial<PromptReviewer> | null,
    diffs = store(diff('a.ts') + diff('b.ts')),
  ) => {
    const step = createPromptStep({
      diffs,
      loadReviewer: async () => (reviewerOver === null ? null : { ...reviewer, ...reviewerOver }),
      nonce: () => NONCE,
    });
    const c = ctx(outputs());
    return (await step.run(step.input(c), c)).output as StepOutput;
  };

  it('records the reviewer and the hash of every part, and never the prompt itself', async () => {
    const out = await run({});
    expect(out['reviewer']).toEqual({ slug: 'correctness', version_id: 'v1' });
    expect(out['record'].files.map((f: { id: string }) => f.id)).toEqual([
      'trust-rules',
      'juror-correctness',
    ]);
    expect(out['record'].content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out['record'].blocks.map((b: { kind: string }) => b.kind)).toEqual([
      'pull_request',
      'not_reviewed',
      'diff',
      'diff',
    ]);
    expect(JSON.stringify(out)).not.toContain('const a = 1');
    expect(JSON.stringify(out)).not.toContain(NONCE);
  });
  it('stops, with a recorded reason, a prompt over the model’s input cap, and never trims it', async () => {
    await expect(run({ inputCapTokens: 500 })).rejects.toMatchObject({
      kind: 'budget',
      reason: 'prompt_over_cap',
    });
  });
  it('fails terminally with no reviewer', async () => {
    await expect(run(null)).rejects.toMatchObject({ kind: 'terminal', reason: 'no_reviewer' });
  });
  it('keys its input by the turn and the plan, and a rebuild has the recorded content hash', async () => {
    const step = createPromptStep({ diffs: store(''), loadReviewer: async () => null });
    expect(step.name).toBe('prompt');
    expect(step.input(ctx(outputs()))).toEqual({ turn_id: 'turn-1', fitted_tokens: 100 });
    const out = await run({});
    const again = await assemblePrompt(
      ctx(outputs()),
      { diffs: store(diff('a.ts') + diff('b.ts')) },
      reviewer,
      'e'.repeat(32),
    );
    expect(again.record.content_sha256).toBe(out['record'].content_sha256);
  });
});
