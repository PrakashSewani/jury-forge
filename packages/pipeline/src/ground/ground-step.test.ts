import type { DiffStore, JobJson } from '@jury-forge/contracts';
import { StepFailure } from '@jury-forge/domain';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../run-turn.ts';
import { createGroundStep } from './ground-step.ts';

const turn = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 's',
  generation: 0,
  status: 'running' as const,
};
const PATCH =
  'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n+const rows = all(tenantId);\n return a;\n';
const OTHER =
  'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,2 @@\n x\n+const unseen = hidden(secret);\n';
const finding = (over: Record<string, unknown> = {}) => ({
  index: 0,
  file: 'src/a.ts',
  line: 2,
  severity: 'high',
  category: 'correctness',
  title: 'T',
  body: 'B',
  evidence: 'const rows = all(tenantId);',
  confidence: 0.8,
  ...over,
});

const store = (text: string | null): DiffStore => ({
  maxBytes: 1,
  async put() {
    throw new Error('unused');
  },
  async get() {
    return text === null ? null : new TextEncoder().encode(text);
  },
});
function outputs(
  findings: unknown[],
  over: { plan?: Record<string, unknown>; fetch?: Record<string, unknown> } = {},
): Map<string, JobJson> {
  return new Map<string, JobJson>([
    ['fetch', { diff: { status: 'stored', artefact_id: 'a1' }, ...over.fetch } as JobJson],
    ['plan', { order: ['src/a.ts'], reviewable: true, ...over.plan } as JobJson],
    ['juror', { findings, prompt_sha256: 'p'.repeat(64) } as JobJson],
  ]);
}
// biome-ignore lint/suspicious/noExplicitAny: a stored step output, read field by field
type Out = Record<string, any>;
async function run(
  o: Map<string, JobJson>,
  over: { diff?: string | null; scope?: boolean; known?: Map<string, 'dismissed' | 'wrong'> } = {},
): Promise<Out> {
  const step = createGroundStep({
    diffs: store(over.diff === undefined ? PATCH + OTHER : over.diff),
    loadScope: async () => (over.scope === false ? null : { repositoryId: 'repo-1' }),
    suppressed: async () => over.known ?? new Map(),
  });
  const ctx: StepContext = { turn, outputs: o, signal: new AbortController().signal, attempt: 1 };
  return (await step.run(step.input(ctx), ctx)).output as Out;
}

describe('the ground step', () => {
  it('grounds what the diff shows, with its identity, and counts what it did', async () => {
    const out = await run(outputs([finding()]));
    expect(out['counts']).toEqual({
      proposed: 1,
      grounded: 1,
      suppressed: 0,
      dropped: 0,
      merged: 0,
    });
    expect(out['grounded'][0]).toMatchObject({
      index: 0,
      path: 'src/a.ts',
      line: 2,
      start_line: null,
      severity: 'high',
      relocated_from: null,
    });
    expect(out['grounded'][0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(out['grounded'][0].anchor_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drops what is invented, in a file not shown, or on a line not in the diff, each with its reason, and never posts it', async () => {
    const out = await run(
      outputs([
        finding({ index: 0 }),
        finding({ index: 1, evidence: 'const nothing = like(this);' }),
        finding({
          index: 2,
          file: 'src/b.ts',
          line: 2,
          evidence: 'const unseen = hidden(secret);',
        }),
        finding({ index: 3, file: 'src/ghost.ts' }),
        finding({ index: 4, line: 999, evidence: 'const nothing = like(this);' }),
        finding({ index: 5, title: 'Visit http://evil.example' }),
      ]),
    );
    expect(
      out['dropped'].map((d: { index: number; reason: string }) => [d.index, d.reason]),
    ).toEqual([
      [1, 'evidence_not_found'],
      [2, 'file_not_reviewed'],
      [3, 'file_not_reviewed'],
      [4, 'line_not_in_diff'],
      [5, 'forbidden_content'],
    ]);
    expect(out['grounded'].map((g: { index: number }) => g.index)).toEqual([0]);
    expect(out['counts']).toMatchObject({ proposed: 6, grounded: 1, dropped: 5 });
  });

  it('moves a finding to where its evidence is, and says so', async () => {
    const out = await run(outputs([finding({ line: 3 })]));
    expect(out['grounded'][0]).toMatchObject({ line: 2, relocated_from: 3 });
  });

  it('merges findings that are the same finding, keeping the most severe', async () => {
    const out = await run(
      outputs([
        finding({ index: 0, severity: 'low' }),
        finding({ index: 1, severity: 'high', title: 'Other wording' }),
        finding({ index: 2, severity: 'medium' }),
      ]),
    );
    expect(
      out['grounded'].map((g: { index: number; severity: string }) => [g.index, g.severity]),
    ).toEqual([[1, 'high']]);
    expect(out['merged']).toEqual([
      { kept: 1, dropped: 0 },
      { kept: 1, dropped: 2 },
    ]);
  });

  it('holds back a fingerprint this pull request already has a verdict on, and lists it as suppressed', async () => {
    const first = await run(outputs([finding()]));
    const fp = first['grounded'][0].fingerprint as string;
    const out = await run(outputs([finding()]), { known: new Map([[fp, 'dismissed']]) });
    expect(out['grounded']).toEqual([]);
    expect(out['suppressed']).toEqual([
      { index: 0, fingerprint: fp, path: 'src/a.ts', line: 2, title: 'T', reason: 'dismissed' },
    ]);
    expect(out['counts']).toMatchObject({ grounded: 0, suppressed: 1 });
  });

  it('is the same on the same input: the same findings give the same fingerprints', async () => {
    const a = await run(outputs([finding()]));
    const b = await run(outputs([finding({ title: 'Different words', confidence: 0.1 })]));
    expect(b['grounded'][0].fingerprint).toBe(a['grounded'][0].fingerprint);
  });

  it('fails terminally without a juror answer, a session, or a diff to check against', async () => {
    const without = outputs([finding()]);
    without.delete('juror');
    await expect(run(without)).rejects.toMatchObject({
      kind: 'terminal',
      reason: 'ground_without_juror',
    });
    await expect(run(outputs([finding()]), { scope: false })).rejects.toMatchObject({
      reason: 'pr_not_found',
    });
    await expect(run(outputs([finding()]), { diff: null })).rejects.toMatchObject({
      reason: 'nothing_to_review',
    });
    await expect(
      run(outputs([finding()], { fetch: { diff: { status: 'over_cap' } } })),
    ).rejects.toBeInstanceOf(StepFailure);
  });

  it('keys its input by the turn, the prompt it grounds, and the number proposed', () => {
    const step = createGroundStep({
      diffs: store(''),
      loadScope: async () => null,
      suppressed: async () => new Map(),
    });
    const ctx: StepContext = {
      turn,
      outputs: outputs([finding(), finding({ index: 1 })]),
      signal: new AbortController().signal,
      attempt: 1,
    };
    expect(step.name).toBe('ground');
    expect(step.input(ctx)).toEqual({
      turn_id: 'turn-1',
      prompt_sha256: 'p'.repeat(64),
      proposed: 2,
    });
  });
});
