import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { newSideHunks } from './diff-lines.ts';
import { anchorHash, fingerprint, normaliseLine, normalisePath } from './fingerprint.ts';
import {
  type GroundFile,
  groundFileOf,
  groundFinding,
  hasForbiddenContent,
  mergeByFingerprint,
  type Proposed,
  suggestionApplies,
} from './ground.ts';

const PATCH = [
  'diff --git a/src/orders.ts b/src/orders.ts',
  '--- a/src/orders.ts',
  '+++ b/src/orders.ts',
  '@@ -10,4 +10,6 @@ function load() {',
  '   const a = 1;',
  '-  const rows = all();',
  '+  const rows = all(tenantId);',
  '+  const filtered = rows.filter((r) => r.open);',
  '   return rows;',
  ' }',
  '@@ -40,2 +42,3 @@ function save() {',
  '   const b = 2;',
  '+  await db.insert(order);',
  '   return b;',
  '',
].join('\n');
const file = (patch = PATCH): GroundFile => groundFileOf(patch);
const files = (patch = PATCH) => new Map([['src/orders.ts', file(patch)]]);
const REPO = 'repo-1';

const proposed = (over: Partial<Proposed> = {}): Proposed => ({
  index: 0,
  file: 'src/orders.ts',
  line: 11,
  severity: 'high',
  category: 'correctness',
  title: 'The tenant may be undefined',
  body: 'When tenantId is undefined every tenant is returned.',
  evidence: 'const rows = all(tenantId);',
  confidence: 0.8,
  ...over,
});

describe('the new side of a patch', () => {
  it('numbers added and context lines in the new file, and leaves out removed lines', () => {
    const hunks = newSideHunks(PATCH);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]?.lines.map((l) => [l.n, l.added, l.text.trim()])).toEqual([
      [10, false, 'const a = 1;'],
      [11, true, 'const rows = all(tenantId);'],
      [12, true, 'const filtered = rows.filter((r) => r.open);'],
      [13, false, 'return rows;'],
      [14, false, '}'],
    ]);
    expect(hunks[1]?.lines.map((l) => l.n)).toEqual([42, 43, 44]);
  });
  it('ignores a no-newline marker, treats a trimmed empty line as context, and never throws', () => {
    const hunks = newSideHunks('@@ -1,3 +1,3 @@\n a\n\n+b\n\\ No newline at end of file\n');
    expect(hunks[0]?.lines.map((l) => [l.n, l.added])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    fc.assert(
      fc.property(fc.string(), (s) => Array.isArray(newSideHunks(s))),
      { numRuns: 500 },
    );
    expect(newSideHunks('no hunks here')).toEqual([]);
  });
});

describe('finding identity', () => {
  const lines = ['  const rows = all(tenantId);', '  return rows;'];
  const fp = (over: Partial<Parameters<typeof fingerprint>[0]> = {}) =>
    fingerprint({
      repositoryId: REPO,
      category: 'correctness',
      path: 'src/orders.ts',
      anchorHash: anchorHash(lines),
      ...over,
    });

  it('is a SHA-256 of the repository, category, path, and anchor', () => {
    expect(fp()).toMatch(/^[0-9a-f]{64}$/);
    expect(fp()).toBe(fp());
    expect(fp({ repositoryId: 'repo-2' })).not.toBe(fp());
    expect(fp({ category: 'security' })).not.toBe(fp());
    expect(fp({ path: 'src/other.ts' })).not.toBe(fp());
    expect(fp({ anchorHash: anchorHash(['different code']) })).not.toBe(fp());
  });
  it('treats equivalent spellings of a path as one, and two different tuples as two', () => {
    for (const p of ['./src/orders.ts', 'src//orders.ts', 'src\\orders.ts', 'src/orders.ts/'])
      expect(fp({ path: p })).toBe(fp());
    expect(normalisePath('./a//b/')).toBe('a/b');
    expect(fp({ repositoryId: 'a', category: 'b\u0000c' })).not.toBe(
      fp({ repositoryId: 'a\u0000b', category: 'c' }),
    );
  });
  it('is stable under any change to whitespace in the anchored code', () => {
    const base = anchorHash(lines);
    expect(anchorHash(['const rows = all(tenantId);', 'return rows;'])).toBe(base);
    expect(anchorHash(['\tconst   rows =\tall(tenantId);  ', '', '        return rows;'])).toBe(
      base,
    );
    expect(anchorHash(['', ...lines, '   '])).toBe(base);
    expect(anchorHash(['const rows = all(tenantId);', 'return  rows ;'])).not.toBe(base);
  });
  it('property: reformatting whitespace never changes the anchor hash or the fingerprint; changing a token always does', () => {
    const arbLine = fc.stringMatching(/^[a-zA-Z0-9_(){};=. ]{1,40}$/);
    fc.assert(
      fc.property(
        fc.array(arbLine, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 0, max: 3 }),
        (ls, extra) => {
          const reformatted = ls.map((l) => `${' '.repeat(extra)}\t${l.replace(/ /g, '   ')}  `);
          expect(anchorHash(reformatted)).toBe(anchorHash(ls));
          const f = (a: string) =>
            fingerprint({
              repositoryId: REPO,
              category: 'correctness',
              path: 'a.ts',
              anchorHash: a,
            });
          expect(f(anchorHash(reformatted))).toBe(f(anchorHash(ls)));
          const changed = [...ls, 'token_that_was_not_there'];
          expect(anchorHash(changed)).not.toBe(anchorHash(ls));
        },
      ),
      { numRuns: 300 },
    );
    expect(normaliseLine('  a \t b  ')).toBe('a b');
  });
  it('does not depend on the line number or the model’s wording: the same code is the same finding, wherever it moves', () => {
    const shifted = PATCH.replace('@@ -10,4 +10,6 @@', '@@ -50,4 +50,6 @@');
    const a = groundFinding(proposed(), files(), REPO);
    const b = groundFinding(
      proposed({
        line: 51,
        title: 'Another title',
        body: 'Other words.',
        severity: 'low',
        confidence: 0.1,
      }),
      files(shifted),
      REPO,
    );
    expect(a.ok && b.ok && a.finding.fingerprint === b.finding.fingerprint).toBe(true);
    expect(a.ok && a.finding.line).toBe(11);
    expect(b.ok && b.finding.line).toBe(51);
  });
  it('property: a reformatted patch grounds to the same fingerprint (whitespace stable end to end)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4 }), fc.boolean(), (pad, tabs) => {
        const spaced = PATCH.split('\n')
          .map((l) =>
            l.startsWith('+') ? `+${tabs ? '\t' : ' '.repeat(pad)}${l.slice(1).trim()}  ` : l,
          )
          .join('\n');
        const a = groundFinding(proposed(), files(), REPO);
        const b = groundFinding(proposed(), files(spaced), REPO);
        expect(a.ok && b.ok).toBe(true);
        if (a.ok && b.ok) expect(b.finding.fingerprint).toBe(a.finding.fingerprint);
      }),
      { numRuns: 100 },
    );
  });
});

describe('grounding a finding against the diff', () => {
  it('grounds a finding whose line and evidence are in the diff, and gives it its identity', () => {
    const r = groundFinding(proposed(), files(), REPO);
    expect(r).toMatchObject({
      ok: true,
      finding: {
        path: 'src/orders.ts',
        line: 11,
        startLine: null,
        relocatedFrom: null,
        rangeTrimmed: false,
        suggestion: null,
      },
    });
    expect(r.ok && r.finding.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.ok && r.finding.anchorHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('matches the evidence with whitespace normalised, and across lines', () => {
    expect(
      groundFinding(proposed({ evidence: 'const   rows =\n   all(tenantId);' }), files(), REPO).ok,
    ).toBe(true);
    const r = groundFinding(
      proposed({
        line: 11,
        evidence: 'const rows = all(tenantId); const filtered = rows.filter((r) => r.open);',
      }),
      files(),
      REPO,
    );
    // The evidence covers the line the model named, so the finding stays where the model put it.
    expect(r).toMatchObject({
      ok: true,
      finding: { line: 11, relocatedFrom: null, rangeTrimmed: false },
    });
  });
  it('moves a finding to where its evidence really is, and says it did', () => {
    const r = groundFinding(
      proposed({ line: 13, evidence: 'await db.insert(order);' }),
      files(),
      REPO,
    );
    expect(r).toMatchObject({ ok: true, finding: { line: 43, relocatedFrom: 13 } });
    // Several occurrences: the nearest to the named line.
    const twice = PATCH.replace('   return b;', '+  const rows = all(tenantId);\n   return b;');
    const near = groundFinding(proposed({ line: 44 }), files(twice), REPO);
    expect(near).toMatchObject({ ok: true, finding: { line: 44, relocatedFrom: null } });
  });
  it('drops what is not about the code it was shown, with the reason', () => {
    const drop = (p: Partial<Proposed>, f = files()) => {
      const r = groundFinding(proposed(p), f, REPO);
      return r.ok ? 'grounded' : r.reason;
    };
    expect(drop({ file: 'src/not-reviewed.ts' })).toBe('file_not_reviewed');
    // Line 11 is in the diff but the evidence is nowhere in it; line 999 is not in the diff at all.
    expect(drop({ line: 11, evidence: 'const invented = somethingElse(42);' })).toBe(
      'evidence_not_found',
    );
    expect(drop({ line: 999, evidence: 'const invented = somethingElse(42);' })).toBe(
      'line_not_in_diff',
    );
    expect(drop({ evidence: '}' })).toBe('evidence_too_short');
    expect(drop({ evidence: '  a;  ' })).toBe('evidence_too_short');
    expect(drop({ title: 'See https://evil.example/x' })).toBe('forbidden_content');
    expect(drop({ body: 'Look: ![x](http://a/b.png)' })).toBe('forbidden_content');
    expect(drop({ body: '<img src=x onerror=alert(1)>' })).toBe('forbidden_content');
  });
  it('a finding is never grounded on evidence that is not in the diff, whatever it says (property)', () => {
    const arbInvented = fc.stringMatching(/^[A-Za-z]{8,30}[0-9]{3}[A-Za-z]{4,10}$/);
    fc.assert(
      fc.property(arbInvented, fc.integer({ min: 1, max: 60 }), (evidence, line) => {
        const r = groundFinding(proposed({ evidence, line }), files(), REPO);
        expect(r.ok).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
  it('a grounded finding’s evidence always occurs in the lines it is anchored to (property)', () => {
    const all = newSideHunks(PATCH).flatMap((h) => h.lines);
    const arbLine = fc.constantFrom(...all);
    fc.assert(
      fc.property(arbLine, fc.integer({ min: -3, max: 3 }), (picked, shift) => {
        const r = groundFinding(
          proposed({
            evidence: picked.text.trim() === '' ? 'const a = 1;' : picked.text,
            line: picked.n + shift,
          }),
          files(),
          REPO,
        );
        if (!r.ok) return;
        const span = all.filter(
          (l) => l.n >= (r.finding.startLine ?? r.finding.line) && l.n <= r.finding.line,
        );
        const text = span.map((l) => normaliseLine(l.text)).join(' ');
        expect(text).toContain(normaliseLine(r.finding.evidence));
      }),
      { numRuns: 300 },
    );
  });
  it('keeps a range that lies in one hunk, and trims one that does not', () => {
    expect(
      groundFinding(
        proposed({
          line: 12,
          startLine: 11,
          evidence: 'const filtered = rows.filter((r) => r.open);',
        }),
        files(),
        REPO,
      ),
    ).toMatchObject({ ok: true, finding: { line: 12, startLine: 11, rangeTrimmed: false } });
    expect(groundFinding(proposed({ line: 11, startLine: 3 }), files(), REPO)).toMatchObject({
      ok: true,
      finding: { startLine: null, rangeTrimmed: true },
    });
    expect(
      groundFinding(
        proposed({ line: 43, startLine: 14, evidence: 'await db.insert(order);' }),
        files(),
        REPO,
      ),
    ).toMatchObject({ ok: true, finding: { startLine: null, rangeTrimmed: true } });
  });
});

describe('suggested fixes', () => {
  const f = file();
  it('accepts a replacement block of a sane size', () => {
    expect(suggestionApplies('  const rows = all(requireTenant(tenantId));', f)).toBe(true);
  });
  it('refuses an empty one, one with a code fence, and one that is too long', () => {
    expect(suggestionApplies('  ', f)).toBe(false);
    expect(suggestionApplies('a\n```\nb', f)).toBe(false);
    expect(suggestionApplies(Array(61).fill('x').join('\n'), f)).toBe(false);
    expect(suggestionApplies('x'.repeat(501), f)).toBe(false);
  });
  it('checks a unified diff against the new file’s lines, and refuses one that does not match or cannot be checked', () => {
    const ok =
      '@@ -11,1 +11,1 @@\n-  const rows = all(tenantId);\n+  const rows = all(requireTenant(tenantId));';
    expect(suggestionApplies(ok, f)).toBe(true);
    expect(suggestionApplies(ok.replace('all(tenantId)', 'all(other)'), f)).toBe(false);
    expect(suggestionApplies('@@ -500,1 +500,1 @@\n-unknown\n+x', f)).toBe(false);
    expect(suggestionApplies('@@ -1,1 +1,1 @@\n+only added', f)).toBe(false);
  });
  it('keeps the finding when its suggestion does not apply, and says it dropped the suggestion', () => {
    const r = groundFinding(
      proposed({
        suggestion: {
          description: 'Require it.',
          patch: '@@ -11,1 +11,1 @@\n-nothing like this\n+x',
        },
      }),
      files(),
      REPO,
    );
    expect(r).toMatchObject({ ok: true, finding: { suggestion: null, suggestionDropped: true } });
    const good = groundFinding(
      proposed({
        suggestion: {
          description: 'Require it.',
          patch: 'const rows = all(requireTenant(tenantId));',
        },
      }),
      files(),
      REPO,
    );
    expect(good).toMatchObject({ ok: true, finding: { suggestionDropped: false } });
    expect(good.ok && good.finding.suggestion).not.toBeNull();
  });
});

describe('forbidden content', () => {
  it('finds links, images, and HTML, and leaves generics and ordinary prose', () => {
    for (const t of [
      'http://x.y',
      'HTTPS://X.Y',
      'see www.example.com',
      'javascript:alert(1)',
      '![a](b)',
      '[a](b)',
      '<script>',
      '</a>',
      '<IMG src=x>',
    ])
      expect(hasForbiddenContent(t)).toBe(true);
    for (const t of [
      'Array<string> may be empty',
      'a < b && c > d',
      'use `Map<K, V>`',
      'x[0] (the first)',
      'the website is www',
      'an <T> parameter',
    ])
      expect(hasForbiddenContent(t)).toBe(false);
  });
});

describe('one finding for each fingerprint', () => {
  const g = (
    index: number,
    fingerprint: string,
    severity: Proposed['severity'],
    confidence: number,
  ) =>
    ({
      index,
      fingerprint,
      anchorHash: 'a',
      path: 'p',
      line: 1,
      startLine: null,
      severity,
      category: 'c',
      title: 't',
      body: 'b',
      evidence: 'e',
      confidence,
      suggestion: null,
      relocatedFrom: null,
      rangeTrimmed: false,
      suggestionDropped: false,
    }) as const;
  it('keeps the most severe, then the most confident, then the earliest, and lists the rest as merged', () => {
    const out = mergeByFingerprint([
      g(0, 'x', 'low', 0.9),
      g(1, 'x', 'high', 0.2),
      g(2, 'x', 'high', 0.7),
      g(3, 'y', 'low', 0.5),
      g(4, 'x', 'high', 0.7),
    ]);
    expect(out.kept.map((k) => k.index)).toEqual([2, 3]);
    expect(out.merged).toEqual([
      { kept: 2, dropped: 0 },
      { kept: 2, dropped: 1 },
      { kept: 2, dropped: 4 },
    ]);
  });
  it('loses nothing: every finding is kept or merged into one that is (property)', () => {
    const arb = fc.array(
      fc.record({
        fp: fc.constantFrom('a', 'b', 'c'),
        sev: fc.constantFrom('critical', 'high', 'medium', 'low') as fc.Arbitrary<'low'>,
        conf: fc.double({ min: 0, max: 1, noNaN: true }),
      }),
      { maxLength: 20 },
    );
    fc.assert(
      fc.property(arb, (rows) => {
        const input = rows.map((r, i) => g(i, r.fp, r.sev, r.conf));
        const out = mergeByFingerprint(input);
        expect(out.kept.length + out.merged.length).toBe(input.length);
        expect(new Set(out.kept.map((k) => k.fingerprint)).size).toBe(out.kept.length);
        for (const m of out.merged) expect(out.kept.some((k) => k.index === m.kept)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
