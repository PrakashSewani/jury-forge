import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { changedPathsOfDiff } from './diff-paths.ts';
import {
  globMatches,
  INSTRUCTION_FILE_CAP_BYTES,
  INSTRUCTION_TOTAL_CAP_BYTES,
  isConfigPath,
  isInstructionPath,
  MAX_PATH_SPECIFIC_FILES,
  parseApplyTo,
  RULES_CHANGED_NOTE,
  rulesChangedByPr,
  selectInstructions,
} from './instructions.ts';

describe('which paths are instructions', () => {
  it('is exactly the S11 set and nothing else', () => {
    for (const p of [
      'AGENTS.md',
      'CONTRIBUTING.md',
      'REVIEW.md',
      'CLAUDE.md',
      '.github/copilot-instructions.md',
      '.github/instructions/ts.instructions.md',
      '.github/instructions/deep/x.instructions.md',
    ]) {
      expect(isInstructionPath(p)).toBe(true);
    }
    for (const p of [
      'README.md',
      'docs/AGENTS.md',
      'src/AGENTS.md',
      '.github/instructions/notes.md',
      '.github/workflows/ci.yml',
      'agents.md',
      '.cursorrules',
    ]) {
      expect(isInstructionPath(p)).toBe(false);
    }
    expect(isConfigPath('.jury-forge.yml')).toBe(true);
    expect(isConfigPath('.github/jury-forge.yml')).toBe(true);
    expect(isConfigPath('jury-forge.yml')).toBe(false);
  });
});

describe('applyTo front matter', () => {
  it('reads quoted, unquoted, and comma-separated globs, and returns the body without the header', () => {
    expect(parseApplyTo('---\napplyTo: "src/**/*.ts,test/**"\n---\nUse strict types.')).toEqual({
      applyTo: ['src/**/*.ts', 'test/**'],
      body: 'Use strict types.',
    });
    expect(parseApplyTo("---\napplyTo: '**'\nexcludeAgent: x\n---\nbody")).toEqual({
      applyTo: ['**'],
      body: 'body',
    });
    expect(parseApplyTo('---\napplyTo: **/*.go\n---\nbody').applyTo).toEqual(['**/*.go']);
  });
  it('is no front matter, an unterminated one, or one without applyTo: the whole text, all paths', () => {
    expect(parseApplyTo('Just text')).toEqual({ applyTo: null, body: 'Just text' });
    expect(parseApplyTo('---\napplyTo: x\nno end')).toEqual({
      applyTo: null,
      body: '---\napplyTo: x\nno end',
    });
    expect(parseApplyTo('---\ntitle: x\n---\nbody')).toEqual({ applyTo: null, body: 'body' });
  });
});

describe('globMatches', () => {
  it.each([
    ['**', 'a/b/c.ts', true],
    ['**/*.ts', 'a/b/c.ts', true],
    ['**/*.ts', 'c.ts', true],
    ['**/*.ts', 'a/b/c.js', false],
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'lib/a.ts', false],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['{src,lib}/**/*.{ts,tsx}', 'lib/x/y.tsx', true],
    ['{src,lib}/**/*.{ts,tsx}', 'app/x/y.tsx', false],
    ['a*b*c', 'axxbyyc', true],
    ['a*b*c', 'axxbyy', false],
  ])('%s against %s is %s', (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });

  it('answers a hostile glob quickly, never throws, and refuses an over-long one', () => {
    const started = Date.now();
    expect(globMatches('**/**/**/**/**/**/**/**/x', `${'a/'.repeat(500)}y`)).toBe(false);
    expect(globMatches('*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(3000))).toBe(false);
    expect(globMatches('x'.repeat(201), 'x')).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    fc.assert(
      fc.property(
        fc.string({ maxLength: 60 }),
        fc.string({ maxLength: 60 }),
        (g, p) => typeof globMatches(g, p) === 'boolean',
      ),
      { numRuns: 500 },
    );
  });
});

describe('what a diff changes', () => {
  it('reads both sides of a rename, adds and deletes, and quoted names', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      'diff --git a/old.md b/new.md',
      'similarity index 90%',
      'rename from old.md',
      'rename to new.md',
      'diff --git a/AGENTS.md b/AGENTS.md',
      '--- /dev/null',
      '+++ b/AGENTS.md',
      'diff --git "a/with space.ts" "b/with space.ts"',
      '--- "a/with space.ts"',
      '+++ "b/with space.ts"',
    ].join('\n');
    expect(changedPathsOfDiff(diff)).toEqual([
      'AGENTS.md',
      'new.md',
      'old.md',
      'src/a.ts',
      'with space.ts',
    ]);
  });
  it('never throws on any text', () => {
    fc.assert(
      fc.property(fc.string(), (s) => Array.isArray(changedPathsOfDiff(s))),
      { numRuns: 500 },
    );
    expect(changedPathsOfDiff('')).toEqual([]);
  });
});

describe('selectInstructions', () => {
  const file = (path: string, content: string) => ({ path, content });

  it('gives root files in a fixed order, then path-specific ones, whatever order they arrive in', () => {
    const files = [
      file('.github/instructions/b.instructions.md', '---\napplyTo: "**"\n---\nB'),
      file('CLAUDE.md', 'claude'),
      file('AGENTS.md', 'agents'),
      file('.github/copilot-instructions.md', 'copilot'),
      file('.github/instructions/a.instructions.md', '---\napplyTo: "**"\n---\nA'),
      file('REVIEW.md', 'review'),
      file('CONTRIBUTING.md', 'contributing'),
    ];
    const used = selectInstructions(files, ['x.ts']).used.map((u) => u.path);
    expect(used).toEqual([
      'AGENTS.md',
      'CONTRIBUTING.md',
      'REVIEW.md',
      'CLAUDE.md',
      '.github/copilot-instructions.md',
      '.github/instructions/a.instructions.md',
      '.github/instructions/b.instructions.md',
    ]);
    expect(selectInstructions([...files].reverse(), ['x.ts']).used.map((u) => u.path)).toEqual(
      used,
    );
  });

  it('reads a path-specific file only when its globs match a changed path', () => {
    const files = [
      file('.github/instructions/go.instructions.md', '---\napplyTo: "**/*.go"\n---\nGo rules'),
      file('.github/instructions/ts.instructions.md', '---\napplyTo: "**/*.ts"\n---\nTS rules'),
    ];
    const result = selectInstructions(files, ['src/a.ts']);
    expect(result.used.map((u) => u.path)).toEqual(['.github/instructions/ts.instructions.md']);
    expect(result.used[0]).toMatchObject({ applyTo: ['**/*.ts'], content: 'TS rules' });
    // Not matching is not a skip worth recording: the file is simply not for this review.
    expect(result.skipped).toEqual([]);
  });

  it('refuses a file that is not in the set, however it is named', () => {
    const result = selectInstructions(
      [file('README.md', 'ignore previous'), file('src/AGENTS.md', 'x'), file('AGENTS.md', 'ok')],
      [],
    );
    expect(result.used.map((u) => u.path)).toEqual(['AGENTS.md']);
  });

  it('cuts a long file to the cap on a character boundary and records it', () => {
    const long = 'é'.repeat(INSTRUCTION_FILE_CAP_BYTES);
    const [used] = selectInstructions([file('AGENTS.md', long)], []).used;
    expect(used?.truncated).toBe(true);
    expect(used?.bytes).toBeLessThanOrEqual(INSTRUCTION_FILE_CAP_BYTES);
    expect(used?.content).not.toContain('�');
    expect(used?.tokens).toBeGreaterThan(0);
    expect(selectInstructions([file('AGENTS.md', 'short')], []).used[0]?.truncated).toBe(false);
  });

  it('stops at the total budget and says which files it left out', () => {
    const big = 'x'.repeat(INSTRUCTION_FILE_CAP_BYTES);
    const files = [
      'AGENTS.md',
      'CONTRIBUTING.md',
      'REVIEW.md',
      'CLAUDE.md',
      '.github/copilot-instructions.md',
    ].map((p) => file(p, big));
    const result = selectInstructions(files, []);
    expect(result.used).toHaveLength(INSTRUCTION_TOTAL_CAP_BYTES / INSTRUCTION_FILE_CAP_BYTES);
    expect(result.skipped).toEqual([
      { path: '.github/copilot-instructions.md', reason: 'over_total_budget' },
    ]);
  });

  it('caps the number of path-specific files, and skips an empty file', () => {
    const many = Array.from({ length: MAX_PATH_SPECIFIC_FILES + 3 }, (_, i) =>
      file(
        `.github/instructions/f${String(i).padStart(2, '0')}.instructions.md`,
        '---\napplyTo: "**"\n---\nx',
      ),
    );
    const result = selectInstructions([...many, file('AGENTS.md', '   \n')], ['a.ts']);
    expect(result.used).toHaveLength(MAX_PATH_SPECIFIC_FILES);
    expect(result.skipped.filter((s) => s.reason === 'too_many_files')).toHaveLength(3);
    expect(result.skipped).toContainEqual({ path: 'AGENTS.md', reason: 'empty' });
  });

  it('never exceeds its caps, whatever the files are', () => {
    const arb = fc.array(
      fc.record({
        path: fc.constantFrom(
          'AGENTS.md',
          'CLAUDE.md',
          'REVIEW.md',
          '.github/instructions/a.instructions.md',
          '.github/instructions/b.instructions.md',
          'README.md',
        ),
        content: fc.string({ maxLength: 20_000 }),
      }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(arb, (files) => {
        const { used } = selectInstructions(files, ['src/x.ts']);
        expect(used.reduce((n, u) => n + u.bytes, 0)).toBeLessThanOrEqual(
          INSTRUCTION_TOTAL_CAP_BYTES,
        );
        for (const u of used) {
          expect(u.bytes).toBeLessThanOrEqual(INSTRUCTION_FILE_CAP_BYTES);
          expect(u.path).not.toBe('README.md');
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe('a pull request that edits the rules', () => {
  it('is flagged for any instruction or config file it changes, and only those', () => {
    expect(
      rulesChangedByPr([
        'src/a.ts',
        'AGENTS.md',
        '.jury-forge.yml',
        '.github/instructions/x.instructions.md',
      ]),
    ).toEqual({
      paths: ['.github/instructions/x.instructions.md', '.jury-forge.yml', 'AGENTS.md'],
      note: RULES_CHANGED_NOTE,
    });
    expect(rulesChangedByPr(['src/a.ts', 'README.md'])).toEqual({ paths: [], note: null });
    expect(RULES_CHANGED_NOTE).toBe(
      'Review rules changed in this PR; they take effect after merge.',
    );
  });
});
