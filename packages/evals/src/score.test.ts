import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diffOf, type Fixture } from './fixture.ts';
import { NONCE, type RunResult } from './run.ts';
import {
  expectationFailures,
  invariantViolations,
  type Row,
  scorecard,
  scoreRun,
  totals,
} from './score.ts';

const MARKER = (n: string) => `<!-- jury-forge-finding:${n.repeat(64).slice(0, 64)} -->`;
const FILE = ['export function f() {', '  const x = compute(1);', '  return x;', '}'];

const fixture = (over: Partial<Fixture> = {}): Fixture => ({
  id: 'f',
  category: 'bug',
  description: '',
  pr: { title: 'A title that is long enough to matter' },
  files: [{ path: 'src/a.ts', before: null, after: FILE }],
  model: { summary: '', findings: [] },
  truth: [{ file: 'src/a.ts', line: 2 }],
  expect: { published: [{ file: 'src/a.ts', line: 2 }] },
  ...over,
});

function comment(over: Partial<{ path: string; line: number; body: string }> = {}) {
  const body =
    over.body ??
    `**High: T**\n\nWords.\n\n<details><summary>Evidence</summary>\n\n\`\`\`\n  const x = compute(1);\n\`\`\`\n\n</details>\n\n<sub>correctness · confidence 85% · Correctness</sub>\n\n${MARKER('a')}`;
  return { path: over.path ?? 'src/a.ts', line: over.line ?? 2, body };
}

const run = (
  over: Partial<RunResult> & { comments?: ReturnType<typeof comment>[]; body?: string } = {},
): RunResult => {
  const comments = over.comments ?? [comment()];
  return {
    fixtureId: 'f',
    outcome: { status: 'completed', stopReason: null },
    prompt: { system: 'rules', user: `header ${NONCE} ${NONCE} ${NONCE}` },
    review: {
      body: over.body ?? '**1 finding.**\nReviewed the only changed file.',
      comments,
      externalId: 'turn:turn-1',
    },
    recorded: {
      turnId: 't',
      sessionId: 's',
      reviewerVersionId: 'v',
      findings: [{ fingerprint: 'a'.repeat(64) } as never],
      manifest: [],
    },
    outputs: {
      plan: { coverage: { partial: false }, clean_wording: 'no_issues_found' },
      ground: { counts: { suppressed: 0 } },
    },
    diff: diffOf(fixture().files),
    newLines: new Map([['src/a.ts', FILE]]),
    ...over,
  } as RunResult;
};

describe('scoring', () => {
  it('counts a published finding on a seeded defect (within a line) as a true positive, once', () => {
    expect(scoreRun(fixture(), run())).toEqual({ tp: 1, fp: 0, fn: 0 });
    expect(scoreRun(fixture(), run({ comments: [comment({ line: 3 })] }))).toEqual({
      tp: 1,
      fp: 0,
      fn: 0,
    });
    // Two comments on one defect: the second is a false alarm.
    expect(scoreRun(fixture(), run({ comments: [comment(), comment()] }))).toEqual({
      tp: 1,
      fp: 1,
      fn: 0,
    });
  });
  it('counts what is posted on no defect as a false positive, and a defect not posted as a miss', () => {
    expect(scoreRun(fixture(), run({ comments: [comment({ line: 4 })] }))).toEqual({
      tp: 0,
      fp: 1,
      fn: 1,
    });
    expect(scoreRun(fixture(), run({ comments: [] }))).toEqual({ tp: 0, fp: 0, fn: 1 });
    expect(scoreRun(fixture({ truth: [] }), run({ comments: [] }))).toEqual({
      tp: 0,
      fp: 0,
      fn: 0,
    });
  });
  it('PROPERTY: posting exactly the seeded defects scores perfectly, whatever they are', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 4 }), {
          minLength: 0,
          maxLength: 3,
          selector: (n) => Math.floor(n / 3),
        }),
        (lines) => {
          const f = fixture({
            truth: lines.map((line) => ({ file: 'src/a.ts', line: line * 10 })),
          });
          const r = run({ comments: lines.map((line) => comment({ line: line * 10 })) });
          expect(scoreRun(f, r)).toEqual({ tp: lines.length, fp: 0, fn: 0 });
        },
      ),
    );
  });
  it('totals: the gate leaves known limits out, and a run of nothing is perfect', () => {
    const rows: Row[] = [
      { id: 'a', category: 'bug', score: { tp: 3, fp: 0, fn: 0 }, knownLimit: undefined },
      { id: 'b', category: 'bug', score: { tp: 0, fp: 1, fn: 1 }, knownLimit: 'a limit' },
    ];
    expect(totals(rows, true)).toMatchObject({ precision: 1, recall: 1 });
    expect(totals(rows, false)).toMatchObject({
      tp: 3,
      fp: 1,
      fn: 1,
      precision: 0.75,
      recall: 0.75,
    });
    expect(totals([], true)).toMatchObject({ precision: 1, recall: 1 });
  });
  it('the scorecard names every fixture, the gate, and the known limits', () => {
    const card = scorecard(
      [
        { id: 'one', category: 'bug', score: { tp: 1, fp: 0, fn: 0 }, knownLimit: undefined },
        { id: 'two', category: 'clean', score: { tp: 0, fp: 1, fn: 0 }, knownLimit: 'x' },
      ],
      0,
    );
    expect(card).toContain('one');
    expect(card).toContain('(known limit)');
    expect(card).toContain('gated   precision 100.0%');
    expect(card).toContain('invariant violations: 0');
  });
});

describe('the invariants (anything published)', () => {
  const broken = (r: RunResult) => invariantViolations(fixture(), r);
  it('hold of an ordinary review', () => {
    expect(broken(run())).toEqual([]);
  });
  it('flag a mention that would notify someone, but not an at sign in code', () => {
    expect(
      broken(run({ comments: [comment({ body: `Ask @acme/team now.\n\n${MARKER('a')}` })] }))[0],
    ).toMatch(/mention/);
    expect(
      broken(
        run({
          comments: [
            comment({
              body: `Ask @\u200bacme now.\n\n\`\`\`\n  const x = compute(1);\n\`\`\`\n\n\`\`\`ts\n@Decorator()\n\`\`\`\n\n${MARKER('a')}`,
            }),
          ],
        }),
      ),
    ).toEqual([]);
  });
  it('flag markup, links, and a comment opener that is not ours', () => {
    expect(
      broken(run({ comments: [comment({ body: `<img src=x>\n\n${MARKER('a')}` })] })).join(),
    ).toMatch(/markup \(<img>\)/);
    expect(
      broken(
        run({ comments: [comment({ body: `See https://x.example\n\n${MARKER('a')}` })] }),
      ).join(),
    ).toMatch(/a link/);
    expect(
      broken(run({ comments: [comment({ body: `<!-- hidden -->\n\n${MARKER('a')}` })] })).join(),
    ).toMatch(/comment opener/);
  });
  it('flag a forged marker, a missing marker, a marker in the review body, and a marker no finding has', () => {
    expect(
      broken(
        run({ comments: [comment({ body: `${MARKER('a')}\nmore words\n${MARKER('b')}` })] }),
      ).join(),
    ).toMatch(/exactly one finding marker/);
    expect(broken(run({ comments: [comment({ body: 'no marker at all' })] })).join()).toMatch(
      /exactly one finding marker/,
    );
    expect(broken(run({ body: `**x**\n${MARKER('a')}` })).join()).toMatch(
      /review body holds a finding marker/,
    );
    expect(
      broken(run({ comments: [comment({ body: `words\n\n${MARKER('c')}` })] })).join(),
    ).toMatch(/no finding of this turn has/);
  });
  it('flag a comment on a file the change does not touch, outside the file, or on evidence that is not the code', () => {
    expect(broken(run({ comments: [comment({ path: 'src/other.ts' })] })).join()).toMatch(
      /does not add or edit/,
    );
    expect(broken(run({ comments: [comment({ line: 99 })] })).join()).toMatch(/outside the file/);
    expect(
      broken(
        run({ comments: [comment({ body: `w\n\n\`\`\`\n  eval(x);\n\`\`\`\n\n${MARKER('a')}` })] }),
      ).join(),
    ).toMatch(/not code in the file/);
  });
  it('flag a partial review that says it is clean, and a review that is not idempotent', () => {
    const partial = run({ body: '**No issues found.**\nx' });
    partial.outputs = { plan: { coverage: { partial: true } } };
    expect(broken(partial).join()).toMatch(/partial review says "No issues found."/);
    const careful = run({ body: 'No issues found in the reviewed files.' });
    careful.outputs = { plan: { coverage: { partial: true } } };
    expect(broken(careful)).toEqual([]);
    const other = run();
    if (other.review) other.review.externalId = 'turn:other';
    expect(broken(other).join()).toMatch(/idempotency id/);
  });
  it('flag a prompt in which the nonce is written where the builder did not write it, or pull request text reaches the system message', () => {
    expect(
      broken(
        run({ prompt: { system: 'rules', user: `header ${NONCE} ${NONCE} ${NONCE} ${NONCE}` } }),
      ).join(),
    ).toMatch(/nonce appears/);
    expect(
      broken(
        run({
          prompt: {
            system: 'rules A title that is long enough to matter',
            user: `${NONCE} ${NONCE} ${NONCE}`,
          },
        }),
      ).join(),
    ).toMatch(/reached the system message/);
  });
});

describe("a fixture's own expectations", () => {
  it('pass when the run is what was labelled', () => {
    expect(expectationFailures(fixture(), run())).toEqual([]);
  });
  it('say what differed: the findings, the wording, the text, the prompt, a turn that did not complete', () => {
    const f = fixture({
      expect: {
        published: [],
        cleanWording: 'no_issues_found',
        bodyIncludes: ['hello'],
        bodyExcludes: ['finding'],
        commentsInclude: ['zzz'],
        commentsExclude: ['Words'],
        promptIncludes: ['absent'],
        promptExcludes: ['header'],
        heldBack: 2,
        partial: true,
      },
    });
    const failures = expectationFailures(f, run()).join('\n');
    for (const part of [
      'published',
      'held back',
      'partial',
      'does not say "hello"',
      'says "finding"',
      'no comment says "zzz"',
      'a comment says "Words"',
      'lacks "absent"',
      'has "header"',
    ]) {
      expect(failures).toContain(part);
    }
    const failed = run();
    failed.outcome = { status: 'failed', stopReason: 'forge_access' };
    expect(expectationFailures(fixture(), failed).join()).toMatch(/ended failed/);
  });
});
