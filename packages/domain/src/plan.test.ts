import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type FilePatch, splitDiff } from './diff.ts';
import {
  cleanWording,
  coverageLine,
  coverageOf,
  isGeneratedPath,
  isNeverQuote,
  languageOf,
  type ManifestEntry,
  mainLanguages,
  planReview,
  unavailablePlan,
} from './plan.ts';

/** A modified file with `lines` added lines. */
const file = (path: string, lines = 5, removed = 1): string =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${lines} @@\n${'-old\n'.repeat(removed)}${'+new line of code\n'.repeat(lines)}`;
const deletion = (path: string, lines = 5): string =>
  `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1,${lines} +0,0 @@\n${'-gone\n'.repeat(lines)}`;
const patches = (...parts: string[]): FilePatch[] => splitDiff(parts.join(''));

describe('splitDiff', () => {
  it('gives one patch for each file, with its status and counts', () => {
    const diff = [
      file('src/a.ts', 3, 2),
      `diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n`,
      deletion('old.ts', 4),
      'diff --git a/x.ts b/y.ts\nsimilarity index 100%\nrename from x.ts\nrename to y.ts\n',
      'diff --git a/z.ts b/w.ts\nsimilarity index 80%\nrename from z.ts\nrename to w.ts\n--- a/z.ts\n+++ b/w.ts\n@@ -1 +1 @@\n-1\n+2\n',
      'diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n',
    ].join('');
    const out = splitDiff(diff);
    expect(
      out.map((p) => [p.path, p.status, p.additions, p.deletions, p.binary, p.renameOnly]),
    ).toEqual([
      ['src/a.ts', 'modified', 3, 2, false, false],
      ['new.ts', 'added', 2, 0, false, false],
      ['old.ts', 'deleted', 0, 4, false, false],
      ['y.ts', 'renamed', 0, 0, false, true],
      ['w.ts', 'renamed', 1, 1, false, false],
      ['img.png', 'modified', 0, 0, true, false],
    ]);
    expect(out[3]?.oldPath).toBe('x.ts');
    expect(out[0]?.oldPath).toBeNull();
  });
  it('puts every line of the diff in exactly one patch, and never throws', () => {
    const diff = [file('a.ts'), file('b.ts'), deletion('c.ts')].join('');
    expect(
      splitDiff(diff)
        .map((p) => p.patch)
        .join('\n'),
    ).toBe(diff);
    fc.assert(
      fc.property(fc.string(), (s) => Array.isArray(splitDiff(s))),
      { numRuns: 500 },
    );
    expect(splitDiff('no diff here')).toEqual([]);
  });
  it('does not count a `+++`-looking line inside a hunk as a header', () => {
    const [p] = splitDiff(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n+++ not a header\n+real\n',
    );
    expect(p?.path).toBe('a.ts');
    expect(p?.additions).toBe(2);
  });
});

describe('what is never read', () => {
  it.each([
    '.env',
    'config/.env.production',
    'id_rsa',
    'keys/server.pem',
    'a/b/cert.p12',
    'secrets.yml',
    'credentials.json',
    '.npmrc',
    'terraform.tfstate',
  ])('%s is never quoted', (p) => {
    expect(isNeverQuote(p)).toBe(true);
  });
  it.each(['src/env.ts', 'docs/secret-santa.md', 'keyboard.ts', 'src/environment.ts'])(
    '%s is read',
    (p) => {
      expect(isNeverQuote(p)).toBe(false);
    },
  );
  it.each([
    'pnpm-lock.yaml',
    'a/package-lock.json',
    'yarn.lock',
    'Cargo.lock',
    'go.sum',
    'app.min.js',
    'a/dist/x.js',
    'node_modules/x/y.js',
    'src/api.generated.ts',
    'a_pb2.py',
    'x.pb.go',
    'bundle.js.map',
    'packages/store/src/db.generated.ts',
  ])('%s is generated', (p) => {
    expect(isGeneratedPath(p)).toBe(true);
  });
  it.each(['src/lock.ts', 'src/distance.ts', 'src/generate.ts', 'README.md'])('%s is not', (p) => {
    expect(isGeneratedPath(p)).toBe(false);
  });
});

describe('planReview', () => {
  const plan = (diff: string[], budget: number, repoLanguage: string | null = null) =>
    planReview({ patches: patches(...diff), budgetTokens: budget, repoLanguage });
  const states = (p: ReturnType<typeof plan>) =>
    Object.fromEntries(
      p.manifest.map((e) => [e.path, e.reason === null ? e.state : `${e.state}:${e.reason}`]),
    );

  it('reads everything that fits, and says so', () => {
    const p = plan([file('src/a.ts'), file('src/b.ts')], 10_000);
    expect(states(p)).toEqual({ 'src/a.ts': 'reviewed', 'src/b.ts': 'reviewed' });
    expect(coverageLine(p.manifest)).toBe('Reviewed all 2 reviewable changed files.');
    expect(cleanWording(p.manifest)).toBe('no_issues_found');
  });

  it('excludes what policy says, with the reason, and does not count it as unreviewed', () => {
    const p = plan(
      [
        file('src/a.ts'),
        file('pnpm-lock.yaml', 400),
        file('.env', 2),
        'diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\n',
        'diff --git a/m.ts b/n.ts\nrename from m.ts\nrename to n.ts\n',
      ],
      10_000,
    );
    expect(states(p)).toEqual({
      'src/a.ts': 'reviewed',
      'pnpm-lock.yaml': 'excluded:generated/lockfile',
      '.env': 'excluded:never_quote',
      'i.png': 'excluded:binary',
      'n.ts': 'excluded:rename_only',
    });
    expect(coverageOf(p.manifest)).toMatchObject({
      total: 5,
      reviewable: 1,
      reviewed: 1,
      excluded: 4,
      partial: false,
    });
    expect(cleanWording(p.manifest)).toBe('no_issues_found');
    expect(coverageLine(p.manifest)).toContain('4 files were excluded');
  });

  it('excludes a patch that says it is generated, and a secret even when renamed', () => {
    const marker = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+// Code generated by protoc. DO NOT EDIT.\n+x\n`;
    const secret =
      'diff --git a/.env.local b/prod.txt\nrename from .env.local\nrename to prod.txt\n--- a/.env.local\n+++ b/prod.txt\n@@ -1 +1 @@\n-K=1\n+K=2\n';
    expect(states(plan([marker, secret], 10_000))).toEqual({
      'a.ts': 'excluded:generated/lockfile',
      'prod.txt': 'excluded:never_quote',
    });
  });

  it('puts the repo language first, additions before deletion-only files, and the largest patch first', () => {
    const p = plan(
      [
        file('docs/a.md', 5),
        file('src/small.ts', 2),
        file('src/big.ts', 20),
        deletion('src/gone.ts', 30),
        file('pkg/x.go', 3),
        file('app.yml', 3),
      ],
      10_000,
      'go',
    );
    // go (the repo's) first, then typescript (code), then yaml (config), then markdown; deletion-only after additions.
    expect(p.order).toEqual([
      'pkg/x.go',
      'src/big.ts',
      'src/small.ts',
      'src/gone.ts',
      'app.yml',
      'docs/a.md',
    ]);
    expect(p.languages).toEqual(['go', 'typescript', 'yaml', 'markdown']);
  });

  it('summarises what does not fit, skips what cannot even be summarised, and says how much is unread', () => {
    const files = Array.from({ length: 10 }, (_, i) => file(`src/f${i}.ts`, 40));
    const p = plan(files, 1500);
    const counts = coverageOf(p.manifest);
    expect(counts.reviewed).toBeGreaterThan(0);
    expect(counts.reviewed).toBeLessThan(10);
    expect(counts.summarised + counts.skipped).toBe(10 - counts.reviewed);
    expect(p.fittedTokens).toBeLessThanOrEqual(1500);
    expect(counts.partial).toBe(true);
    expect(coverageLine(p.manifest)).toMatch(
      /^Partial coverage: reviewed \d+ of 10 changed files; \d+ not reviewed \(see the list\)\.$/,
    );
    for (const e of p.manifest.filter((x) => x.state === 'summarised' || x.state === 'skipped'))
      expect(e.reason).toBe('over_budget');
  });

  it('one giant patch alone over the budget is summarised, not dropped', () => {
    const p = plan([file('src/huge.ts', 5000), file('src/small.ts', 2)], 800);
    expect(states(p)).toEqual({
      'src/huge.ts': 'summarised:over_budget',
      'src/small.ts': 'reviewed',
    });
  });

  it('a budget of nothing reads nothing and drops nothing', () => {
    const p = plan([file('a.ts'), file('b.ts')], 0);
    expect(p.order).toEqual([]);
    expect(p.manifest).toHaveLength(2);
    expect(p.manifest.every((e) => e.state === 'skipped' && e.reason === 'over_budget')).toBe(true);
    expect(cleanWording(p.manifest)).toBe('nothing_reviewed');
  });

  it('merges a path the diff names twice and names an unnamed file, losing neither', () => {
    const twice = plan(
      [file('a.ts', 3), file('a.ts', 4), 'diff --git a/ b/\n--- /dev/null\n+++ /dev/null\n'],
      10_000,
    );
    expect(twice.manifest.map((e) => e.path)).toEqual(['(unnamed file)', 'a.ts']);
    expect(twice.manifest.find((e) => e.path === 'a.ts')?.additions).toBe(7);
  });

  it('a change the host would not give whole is listed as unread, never as clean', () => {
    const p = unavailablePlan(['b.ts', 'a.ts', 'a.ts'], 1000);
    expect(p.manifest.map((e) => [e.path, e.state, e.reason])).toEqual([
      ['a.ts', 'skipped', 'diff_unavailable'],
      ['b.ts', 'skipped', 'diff_unavailable'],
    ]);
    expect(cleanWording(p.manifest)).toBe('nothing_reviewed');
    expect(coverageLine([])).toBe('This pull request changes no files.');
  });

  it('words an all-excluded change as nothing to review', () => {
    const p = plan([file('pnpm-lock.yaml', 10), file('.env', 1)], 10_000);
    expect(coverageLine(p.manifest)).toBe(
      'No file could be reviewed: 2 changed files are excluded.',
    );
    expect(cleanWording(p.manifest)).toBe('nothing_reviewed');
  });
});

describe('the large-PR corpus: nothing is silently dropped', () => {
  const arbPath = fc.constantFrom(
    'src/a.ts',
    'src/b.ts',
    'src/c.go',
    'docs/x.md',
    'pnpm-lock.yaml',
    '.env',
    'img.png',
    'lib/d.py',
    'conf/e.yml',
    'src/gen.generated.ts',
    'old/f.ts',
    'z.rs',
    'k.sql',
    'm.css',
  );
  const arbPatch: fc.Arbitrary<FilePatch> = fc.record({
    path: arbPath,
    oldPath: fc.constant(null),
    status: fc.constantFrom('modified', 'added', 'deleted') as fc.Arbitrary<'modified'>,
    patch: fc.string({ minLength: 0, maxLength: 2000 }),
    additions: fc.nat(300),
    deletions: fc.nat(300),
    binary: fc.boolean(),
    renameOnly: fc.boolean(),
    hunks: fc.nat(5),
  });
  const arbPlan = fc.record({
    patches: fc.array(arbPatch, { maxLength: 40 }),
    budget: fc.integer({ min: 0, max: 20_000 }),
    lang: fc.option(fc.constantFrom('typescript', 'go', 'python'), { nil: null }),
  });

  it('lists every changed path exactly once, in one state, with a reason unless it was read', () => {
    fc.assert(
      fc.property(arbPlan, ({ patches: ps, budget, lang }) => {
        const plan = planReview({ patches: ps, budgetTokens: budget, repoLanguage: lang });
        const paths = new Set(ps.map((p) => (p.path === '' ? '(unnamed file)' : p.path)));
        expect(plan.manifest.map((e) => e.path).sort()).toEqual([...paths].sort());
        for (const e of plan.manifest) {
          expect(['reviewed', 'summarised', 'skipped', 'excluded']).toContain(e.state);
          expect(e.reason === null).toBe(e.state === 'reviewed');
        }
        const c = coverageOf(plan.manifest);
        expect(c.reviewed + c.summarised + c.skipped + c.excluded).toBe(plan.manifest.length);
        expect(plan.order).toHaveLength(c.reviewed);
      }),
      { numRuns: 400 },
    );
  });

  it('never reads more than the budget, and never reads what policy excludes', () => {
    fc.assert(
      fc.property(arbPlan, ({ patches: ps, budget }) => {
        const plan = planReview({ patches: ps, budgetTokens: budget });
        expect(plan.fittedTokens).toBeLessThanOrEqual(budget);
        for (const e of plan.manifest) {
          if (isNeverQuote(e.path) || isGeneratedPath(e.path)) expect(e.state).toBe('excluded');
          if (e.state === 'excluded') expect(plan.order).not.toContain(e.path);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('is deterministic: the same diff and budget give the same manifest, in any input order', () => {
    fc.assert(
      fc.property(arbPlan, fc.integer(), ({ patches: ps, budget, lang }, seed) => {
        const unique = [...new Map(ps.map((p) => [p.path, p])).values()];
        const shuffled = [...unique].sort(
          (a, b) => ((a.path.charCodeAt(0) * seed) % 7) - ((b.path.charCodeAt(0) * seed) % 7),
        );
        const a = planReview({ patches: unique, budgetTokens: budget, repoLanguage: lang });
        const b = planReview({ patches: shuffled, budgetTokens: budget, repoLanguage: lang });
        expect(b).toEqual(a);
        expect(planReview({ patches: unique, budgetTokens: budget, repoLanguage: lang })).toEqual(
          a,
        );
      }),
      { numRuns: 300 },
    );
  });

  it('NEVER words a clean result while a reviewable file was summarised or skipped', () => {
    fc.assert(
      fc.property(arbPlan, ({ patches: ps, budget }) => {
        const plan = planReview({ patches: ps, budgetTokens: budget });
        const c = coverageOf(plan.manifest);
        const wording = cleanWording(plan.manifest);
        if (c.summarised + c.skipped > 0) expect(wording).not.toBe('no_issues_found');
        if (wording === 'no_issues_found') {
          expect(
            plan.manifest
              .filter((e) => e.state !== 'excluded')
              .every((e) => e.state === 'reviewed'),
          ).toBe(true);
          expect(c.reviewed).toBeGreaterThan(0);
        }
        // And the statement of coverage names partial coverage whenever it applies.
        if (c.partial) expect(coverageLine(plan.manifest)).toMatch(/^Partial coverage:/);
        else expect(coverageLine(plan.manifest)).not.toMatch(/Partial/);
      }),
      { numRuns: 600 },
    );
  });

  it('a manifest with an unreviewed reviewable file is never clean, however it was built by hand', () => {
    for (const state of ['summarised', 'skipped'] as const) {
      const manifest: ManifestEntry[] = [
        {
          path: 'a.ts',
          state: 'reviewed',
          reason: null,
          language: 'typescript',
          additions: 1,
          deletions: 0,
          tokens: 10,
        },
        {
          path: 'b.ts',
          state,
          reason: 'over_budget',
          language: 'typescript',
          additions: 1,
          deletions: 0,
          tokens: 10,
        },
      ];
      expect(cleanWording(manifest)).toBe('no_issues_in_reviewed_files');
    }
  });
});

describe('languages', () => {
  it('knows a language from the path', () => {
    expect(languageOf('a/b.tsx').name).toBe('typescript');
    expect(languageOf('Dockerfile').name).toBe('docker');
    expect(languageOf('LICENSE').name).toBe('other');
    expect(
      mainLanguages(patches(file('a.ts'), file('b.ts'), file('c.md'), file('d.go')), null),
    ).toEqual(['typescript', 'go', 'markdown']);
    expect(mainLanguages(patches(file('a.ts'), file('d.go')), 'go')).toEqual(['go', 'typescript']);
    expect(mainLanguages(patches(file('a.ts')), 'ruby')).toEqual(['typescript']);
  });
});
