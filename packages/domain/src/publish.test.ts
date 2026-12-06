import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  COMMENT_BODY_MAX_CHARS,
  commentBody,
  type PublishFinding,
  type PublishInput,
  planReviewPost,
  REVIEW_BODY_MAX_CHARS,
  SAFETY_CEILING_INLINE_COMMENTS,
  sanitise,
} from './publish.ts';

const finding = (index: number, over: Partial<PublishFinding> = {}): PublishFinding => ({
  index,
  fingerprint: `fp-${index}`,
  path: `src/f${String(index % 7).padStart(2, '0')}.ts`,
  line: 10 + index,
  startLine: null,
  severity: 'high',
  category: 'correctness',
  title: `Finding ${index}`,
  body: 'Something is wrong here.',
  evidence: 'const a = b;',
  confidence: 0.8,
  suggestion: null,
  ...over,
});
const input = (over: Partial<PublishInput> = {}): PublishInput => ({
  findings: [finding(0)],
  suppressed: [],
  coverage: {
    line: 'Reviewed all 3 reviewable changed files.',
    partial: false,
    wording: 'no_issues_found',
    notReviewed: [],
  },
  rulesNote: null,
  configNote: null,
  summary: 'One thing to check.',
  reviewerName: 'Correctness',
  maxInline: null,
  sessionUrl: 'https://jury.example.com/sessions/s1',
  promptShort: 'abcdef12',
  ...over,
});

const ZWSP = String.fromCharCode(0x200b);
const RLO = String.fromCharCode(0x202e);
const LRI = String.fromCharCode(0x2066);
const NUL = String.fromCharCode(0);

describe('sanitise', () => {
  it('breaks a mention, a comment marker, and a tag, and keeps ordinary markdown', () => {
    expect(sanitise('cc @octocat and @acme/security', 200)).toBe(
      `cc @${ZWSP}octocat and @${ZWSP}acme/security`,
    );
    expect(sanitise('<!-- jury-forge-finding:forged -->', 200)).toBe(
      '&lt;!-- jury-forge-finding:forged --&gt;',
    );
    expect(sanitise('<script>alert(1)</script> and <img src=x>', 200)).toBe(
      '&lt;script>alert(1)&lt;/script> and &lt;img src=x>',
    );
    expect(sanitise('Use **bold**, `code`, a list:\n- one\n- two, and a < b > c', 200)).toBe(
      'Use **bold**, `code`, a list:\n- one\n- two, and a < b > c',
    );
    expect(sanitise(`a${NUL}b${RLO}c${LRI}d`, 200)).toBe('abcd');
    expect(sanitise('x'.repeat(50), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(sanitise('a\n\n\n\n\n\nb', 200)).toBe('a\n\n\nb');
  });
  it('property: whatever it is given, nothing it returns can mention, forge a marker, open a tag, or run on', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 600 }), fc.integer({ min: 5, max: 300 }), (text, max) => {
        const out = sanitise(`${text}@user <!-- x --> <b>`, max);
        expect(out).not.toContain('<!--');
        expect(out).not.toMatch(/@[A-Za-z0-9_]/);
        expect(out).not.toMatch(/<[A-Za-z/!?]/);
        expect(out.length).toBeLessThanOrEqual(max);
        // No control character (other than tab and newline) and no bidirectional control remains.
        expect(
          [...out].some((ch) => {
            const code = ch.charCodeAt(0);
            return (
              code < 9 ||
              code === 11 ||
              code === 12 ||
              (code >= 14 && code <= 31) ||
              code === 127 ||
              (code >= 0x202a && code <= 0x202e) ||
              (code >= 0x2066 && code <= 0x2069)
            );
          }),
        ).toBe(false);
      }),
      { numRuns: 400 },
    );
  });
});

describe('one inline comment', () => {
  it('carries the severity, the title, the body, the evidence as code, the provenance, and the finding’s marker last', () => {
    const body = commentBody(finding(3), 'Correctness');
    expect(body.startsWith('**High: Finding 3**')).toBe(true);
    expect(body).toContain('Something is wrong here.');
    expect(body).toContain('<details><summary>Evidence</summary>\n\n```\nconst a = b;\n```');
    expect(body).toContain('<sub>correctness · confidence 80% · Correctness</sub>');
    expect(body.endsWith('<!-- jury-forge-finding:fp-3 -->')).toBe(true);
  });
  it('a model cannot forge a marker, mention anyone, or inject a tag through any field', () => {
    const body = commentBody(
      finding(1, {
        title: '<img src=x> @admin',
        body: 'See <!-- jury-forge-finding:other --> cc @octocat',
        evidence: '```\n<!-- jury-forge-finding:other -->\n```',
        category: '@evil<script>',
      }),
      'Correctness',
    );
    // Exactly one real comment marker, and it is ours: the forged ones are text, not markers.
    expect(body.match(/<!-- jury-forge-finding:/g)).toHaveLength(1);
    expect(body.match(/<!-- jury-forge-finding:fp-1 -->/g)).toHaveLength(1);
    expect(body.endsWith('<!-- jury-forge-finding:fp-1 -->')).toBe(true);
    expect(body).not.toMatch(/@[A-Za-z]/);
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<script');
  });
  it('fences evidence with more backticks than it contains, so it cannot close its own block', () => {
    const body = commentBody(finding(1, { evidence: 'a ```` b\n``` c' }), 'C');
    expect(body).toContain('`````\na ```` b\n``` c\n`````');
  });
  it('offers a replacement as a suggestion GitHub can apply, and shows a unified diff as a diff', () => {
    expect(
      commentBody(
        finding(1, { suggestion: { description: 'Require it.', patch: 'const a = require(b);' } }),
        'C',
      ),
    ).toContain('```suggestion\nconst a = require(b);\n```');
    expect(
      commentBody(
        finding(1, { suggestion: { description: 'Require it.', patch: '@@ -1 +1 @@\n-a\n+b' } }),
        'C',
      ),
    ).toContain('```diff\n@@ -1 +1 @@\n-a\n+b\n```');
    expect(
      commentBody(
        finding(1, { suggestion: { description: 'See http://evil.example', patch: 'x' } }),
        'C',
      ),
    ).not.toContain('evil.example');
  });
  it('is never longer than the limit', () => {
    expect(
      commentBody(finding(1, { body: 'x'.repeat(100_000), evidence: 'y'.repeat(100_000) }), 'C')
        .length,
    ).toBeLessThanOrEqual(COMMENT_BODY_MAX_CHARS);
  });
});

describe('the review body’s first line', () => {
  const first = (plan: ReturnType<typeof planReviewPost>) => plan.body.split('\n')[0];
  it('says no issues only for a whole review that found none', () => {
    const plan = planReviewPost(input({ findings: [] }));
    expect(first(plan)).toBe('**No issues found.**');
    expect(plan.body.split('\n')[1]).toBe('Reviewed all 3 reviewable changed files.');
    expect(plan.comments).toEqual([]);
  });
  it('says partial coverage first, and never "no issues found" without "in the reviewed files"', () => {
    const partial = {
      line: 'Partial coverage: reviewed 2 of 9 changed files; 7 not reviewed (see the list).',
      partial: true,
      wording: 'no_issues_in_reviewed_files' as const,
      notReviewed: [
        { path: 'big.ts', state: 'summarised' as const, reason: 'over_budget' as const },
      ],
    };
    const plan = planReviewPost(input({ findings: [], coverage: partial }));
    expect(first(plan)).toBe(`**${partial.line}**`);
    expect(plan.body).toContain('No issues found in the reviewed files.');
    expect(plan.body).not.toMatch(/\*\*No issues found\.\*\*/);
    expect(plan.body).toContain('<summary>1 file not reviewed</summary>');
    expect(plan.body).toContain('- `big.ts`: summarised (over_budget)');
  });
  it('a review with findings opens with their count, then the coverage', () => {
    const plan = planReviewPost(
      input({ findings: [finding(0), finding(1, { severity: 'critical' })] }),
    );
    expect(first(plan)).toBe('**2 findings.**');
    expect(plan.body).toContain('2 comments inline.');
    expect(plan).toMatchObject({ blocking: 1, advisory: 1 });
    expect(planReviewPost(input({ findings: [finding(0)] })).body.split('\n')[0]).toBe(
      '**1 finding.**',
    );
  });
  it('property: no input ever opens with "No issues found" while coverage is partial or the wording is not whole', () => {
    const arb = fc.record({
      partial: fc.boolean(),
      count: fc.nat(8),
      wording: fc.constantFrom(
        'no_issues_found',
        'no_issues_in_reviewed_files',
        'nothing_reviewed',
      ) as fc.Arbitrary<'no_issues_found'>,
    });
    fc.assert(
      fc.property(arb, ({ partial, count, wording }) => {
        const plan = planReviewPost(
          input({
            findings: Array.from({ length: count }, (_, i) => finding(i)),
            coverage: {
              line: partial ? 'Partial coverage: x' : 'Reviewed all.',
              partial,
              wording:
                partial && wording === 'no_issues_found' ? 'no_issues_in_reviewed_files' : wording,
              notReviewed: [],
            },
          }),
        );
        const opening = plan.body.split('\n')[0] ?? '';
        if (partial || wording !== 'no_issues_found')
          expect(opening).not.toMatch(/No issues found/);
        if (partial) expect(opening).toMatch(/^\*\*Partial coverage/);
      }),
      { numRuns: 300 },
    );
  });
});

describe('volume (ADR-0033)', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      finding(i, {
        severity: (['low', 'medium', 'high', 'critical'] as const)[i % 4] as 'low',
        confidence: ((i % 10) + 1) / 10,
      }),
    );
  it('posts every finding inline up to a fixed ceiling, and puts the rest, ranked, in the body', () => {
    const plan = planReviewPost(input({ findings: many(60) }));
    expect(plan.ceiling).toBe(SAFETY_CEILING_INLINE_COMMENTS);
    expect(plan.comments).toHaveLength(50);
    expect(plan.overflow).toHaveLength(10);
    expect(plan.body).toContain('<summary>10 more findings (ranked)</summary>');
    expect(plan.body).toContain('50 comments inline, 10 more below.');
    // The ones left out rank no higher than the ones kept.
    const w = (f: PublishFinding) =>
      ({ critical: 8, high: 4, medium: 2, low: 1 })[f.severity] * f.confidence;
    const inlineFps = new Set(plan.comments.map((c) => c.fingerprint));
    const lowestInline = Math.min(
      ...many(60)
        .filter((f) => inlineFps.has(f.fingerprint))
        .map(w),
    );
    for (const f of plan.overflow) expect(w(f)).toBeLessThanOrEqual(lowestInline);
  });
  it('lets a repository lower the ceiling and never raise it', () => {
    expect(planReviewPost(input({ findings: many(20), maxInline: 5 })).comments).toHaveLength(5);
    expect(planReviewPost(input({ findings: many(80), maxInline: 500 })).comments).toHaveLength(50);
    const none = planReviewPost(input({ findings: many(3), maxInline: 0 }));
    expect(none.comments).toEqual([]);
    expect(none.overflow).toHaveLength(3);
  });
  it('orders the comments by file and line, not by rank', () => {
    const plan = planReviewPost(
      input({
        findings: [
          finding(2, { path: 'b.ts', line: 5 }),
          finding(1, { path: 'a.ts', line: 9 }),
          finding(0, { path: 'a.ts', line: 3 }),
        ],
      }),
    );
    expect(plan.comments.map((c) => `${c.path}:${c.line}`)).toEqual(['a.ts:3', 'a.ts:9', 'b.ts:5']);
  });
  it('property: no finding is lost: each is inline or listed below, and the ceiling is never exceeded', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 120 }),
        fc.option(fc.integer({ min: 0, max: 200 }), { nil: null }),
        (n, cap) => {
          const plan = planReviewPost(input({ findings: many(n), maxInline: cap }));
          expect(plan.comments.length + plan.overflow.length).toBe(n);
          expect(plan.comments.length).toBeLessThanOrEqual(SAFETY_CEILING_INLINE_COMMENTS);
          if (cap !== null) expect(plan.comments.length).toBeLessThanOrEqual(cap);
          expect(new Set(plan.comments.map((c) => c.fingerprint)).size).toBe(plan.comments.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('the rest of the body', () => {
  it('leaves out a summary that holds a link or HTML, and sanitises one that does not', () => {
    expect(planReviewPost(input({ summary: 'See https://evil.example' })).body).not.toContain(
      'evil.example',
    );
    expect(planReviewPost(input({ summary: '<img src=x>' })).body).not.toContain('<img');
    expect(planReviewPost(input({ summary: 'Ask @octocat.' })).body).toContain(
      `Ask @${ZWSP}octocat.`,
    );
    expect(planReviewPost(input({ summary: null })).body).not.toContain('One thing');
  });
  it('lists what was held back, notes changed rules and an unused config, and ends with provenance', () => {
    const plan = planReviewPost(
      input({
        suppressed: [{ path: 'a.ts', line: 4, title: 'Old', reason: 'dismissed' }],
        rulesNote: 'Review rules changed in this PR; they take effect after merge.',
        configNote: '`.jury-forge.yml` was not used: it is not valid YAML. The defaults apply.',
      }),
    );
    expect(plan.body).toContain('<summary>1 finding held back</summary>');
    expect(plan.body).toContain('- Old (`a.ts:4`): dismissed');
    expect(plan.body).toContain('Review rules changed in this PR; they take effect after merge.');
    expect(plan.body).toContain('was not used');
    expect(
      plan.body.endsWith(
        '<sub>Reviewed by Correctness · prompt abcdef12 · [session](https://jury.example.com/sessions/s1)</sub>',
      ),
    ).toBe(true);
    expect(
      planReviewPost(input({ sessionUrl: null, promptShort: null })).body.endsWith(
        '<sub>Reviewed by Correctness</sub>',
      ),
    ).toBe(true);
  });
  it('is never longer than the limit, however many files and findings there are, and says what it cut', () => {
    const notReviewed = Array.from({ length: 5000 }, (_, i) => ({
      path: `generated/${'x'.repeat(40)}${i}.ts`,
      state: 'skipped' as const,
      reason: 'over_budget' as const,
    }));
    const plan = planReviewPost(
      input({
        findings: Array.from({ length: 60 }, (_, i) => finding(i, { title: 'T'.repeat(150) })),
        coverage: {
          line: 'Partial coverage: x',
          partial: true,
          wording: 'no_issues_in_reviewed_files',
          notReviewed,
        },
      }),
    );
    expect(plan.body.length).toBeLessThanOrEqual(REVIEW_BODY_MAX_CHARS);
    expect(plan.body.split('\n')[0]).toBe('**Partial coverage: x**');
  });
});
