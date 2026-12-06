import type { DiffStore, JobJson } from '@jury-forge/contracts';
import { StepFailure } from '@jury-forge/domain';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../run-turn.ts';
import { createPlanStep, type PlanBudget, PROMPT_OVERHEAD_TOKENS } from './plan-step.ts';

const turn = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 's',
  generation: 0,
  status: 'running' as const,
};
const file = (path: string, lines: number) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines} @@\n-old\n${'+new line of code\n'.repeat(lines)}`;

function store(text: string | null): DiffStore {
  return {
    maxBytes: 2_097_152,
    async put() {
      throw new Error('not used');
    },
    async get() {
      return text === null ? null : new TextEncoder().encode(text);
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: a stored step output, read field by field
type Out = Record<string, any>;

const fetched = (over: Record<string, unknown> = {}) => ({
  pr: { changed_files: 3 },
  diff: { status: 'stored', artefact_id: 'a1', sha256: 'f'.repeat(64), files: ['src/a.ts'] },
  instructions: { files: [{ tokens: 100 }, { tokens: 50 }] },
  ...over,
});

async function run(opts: {
  fetch?: unknown;
  diff?: string | null;
  budget?: PlanBudget | null;
}): Promise<Out> {
  const step = createPlanStep({
    diffs: store(opts.diff === undefined ? file('src/a.ts', 5) : opts.diff),
    loadBudget: async () =>
      opts.budget === undefined ? { inputCapTokens: 100_000, repoLanguage: null } : opts.budget,
  });
  const outputs = new Map<string, JobJson>(
    opts.fetch === null ? [] : [['fetch', (opts.fetch ?? fetched()) as JobJson]],
  );
  const ctx: StepContext = { turn, outputs, signal: new AbortController().signal, attempt: 1 };
  return (await step.run(step.input(ctx), ctx)).output as Out;
}

describe('the plan step', () => {
  it('reviews a small change whole and words it as complete', async () => {
    const out = await run({});
    expect(out['order']).toEqual(['src/a.ts']);
    expect(out['reviewable']).toBe(true);
    expect(out['clean_wording']).toBe('no_issues_found');
    expect(out['partial_note']).toBeNull();
    expect(out['coverage']).toMatchObject({ reviewed: 1, partial: false });
    expect(out['manifest']).toEqual([
      expect.objectContaining({ path: 'src/a.ts', state: 'reviewed', reason: null }),
    ]);
  });

  it('takes the instruction files and the fixed prompt out of the budget', async () => {
    const out = await run({ budget: { inputCapTokens: 10_000, repoLanguage: null } });
    expect(out['budget_tokens']).toBe(10_000 - PROMPT_OVERHEAD_TOKENS - 150);
    expect(
      (await run({ budget: { inputCapTokens: 1000, repoLanguage: null } }))['budget_tokens'],
    ).toBe(0);
  });

  it('a large change is partial, says so in its first line, and drops nothing', async () => {
    const diff = Array.from({ length: 30 }, (_, i) =>
      file(`src/f${String(i).padStart(2, '0')}.ts`, 200),
    ).join('');
    const out = await run({
      diff,
      fetch: fetched({ pr: { changed_files: 30 } }),
      budget: { inputCapTokens: 3000 + 150 + 2500, repoLanguage: null },
    });
    expect(out['manifest']).toHaveLength(30);
    expect(out['coverage'].partial).toBe(true);
    expect(out['partial_note']).toMatch(
      /^Partial coverage: reviewed \d+ of 30 changed files; \d+ not reviewed \(see the list\)\.$/,
    );
    expect(out['clean_wording']).toBe('no_issues_in_reviewed_files');
    expect(out['fitted_tokens']).toBeLessThanOrEqual(out['budget_tokens']);
    expect(out['order'].length).toBe(out['coverage'].reviewed);
  });

  it('a diff over the artefact cap lists its files as unread, and is not reviewable', async () => {
    const out = await run({
      fetch: fetched({ diff: { status: 'over_cap', bytes: 3_000_000, files: ['a.ts', 'b.ts'] } }),
    });
    expect(
      out['manifest'].map((e: { path: string; state: string; reason: string }) => [
        e.path,
        e.state,
        e.reason,
      ]),
    ).toEqual([
      ['a.ts', 'skipped', 'diff_unavailable'],
      ['b.ts', 'skipped', 'diff_unavailable'],
    ]);
    expect(out['reviewable']).toBe(false);
    expect(out['clean_wording']).toBe('nothing_reviewed');
    expect(out['incomplete']).toBeNull();
  });

  it('a diff the host would not give says how many files it could not read', async () => {
    const out = await run({
      fetch: fetched({ diff: { status: 'too_large' }, pr: { changed_files: 3200 } }),
    });
    expect(out['manifest']).toEqual([]);
    expect(out['incomplete']).toEqual({ changed_files: 3200 });
    expect(out['partial_note']).toBe(
      'Nothing was reviewed: GitHub would not give the 3200 changed files of this pull request.',
    );
    expect(out['clean_wording']).toBe('nothing_reviewed');
    expect(out['reviewable']).toBe(false);
  });

  it('a stored diff that has expired is listed as unread, never reviewed as empty', async () => {
    const out = await run({ diff: null });
    expect(out['manifest'][0]).toMatchObject({
      path: 'src/a.ts',
      state: 'skipped',
      reason: 'diff_unavailable',
    });
    expect(out['clean_wording']).toBe('nothing_reviewed');
  });

  it('a change of only generated and secret files has nothing to review', async () => {
    const out = await run({ diff: file('pnpm-lock.yaml', 300) + file('.env', 2) });
    expect(out['reviewable']).toBe(false);
    expect(out['clean_wording']).toBe('nothing_reviewed');
    expect(out['coverage_line']).toBe('No file could be reviewed: 2 changed files are excluded.');
  });

  it('uses the repository language to order, and the same input gives the same output', async () => {
    const diff = file('docs/a.md', 3) + file('pkg/x.go', 3) + file('src/b.ts', 3);
    const a = await run({ diff, budget: { inputCapTokens: 100_000, repoLanguage: 'go' } });
    expect(a['order']).toEqual(['pkg/x.go', 'src/b.ts', 'docs/a.md']);
    expect(await run({ diff, budget: { inputCapTokens: 100_000, repoLanguage: 'go' } })).toEqual(a);
  });

  it('fails terminally with no reviewer to size for, and with no fetch behind it', async () => {
    await expect(run({ budget: null })).rejects.toMatchObject({
      kind: 'terminal',
      reason: 'no_reviewer',
    });
    await expect(run({ fetch: null })).rejects.toBeInstanceOf(StepFailure);
  });

  it('keys its input by the turn and the stored diff, so a different diff is a different plan', () => {
    const step = createPlanStep({ diffs: store(''), loadBudget: async () => null });
    const ctx = (sha: string): StepContext => ({
      turn,
      outputs: new Map([['fetch', { diff: { sha256: sha } }]]),
      signal: new AbortController().signal,
      attempt: 1,
    });
    expect(step.input(ctx('a'))).toEqual({ turn_id: 'turn-1', diff_sha256: 'a' });
    expect(step.input(ctx('a'))).not.toEqual(step.input(ctx('b')));
  });
});
