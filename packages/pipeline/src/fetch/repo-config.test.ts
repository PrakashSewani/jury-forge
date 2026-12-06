import { DEFAULT_REPO_CONFIG } from '@jury-forge/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CONFIG_MAX_BYTES, parseRepoConfig } from './repo-config.ts';

const P = '.jury-forge.yml';

describe('parseRepoConfig', () => {
  it('no file, and an empty file, are the defaults and say nothing', () => {
    expect(parseRepoConfig(null, null)).toEqual({
      path: null,
      config: DEFAULT_REPO_CONFIG,
      valid: true,
      warnings: [],
      note: null,
    });
    expect(parseRepoConfig(P, '')).toMatchObject({
      path: P,
      valid: true,
      note: null,
      config: DEFAULT_REPO_CONFIG,
    });
    expect(parseRepoConfig(P, '# only a comment\n')).toMatchObject({
      valid: true,
      config: DEFAULT_REPO_CONFIG,
    });
  });

  it('reads the v1 keys and fills the rest with defaults', () => {
    const result = parseRepoConfig(
      P,
      [
        'version: 1',
        'review:',
        '  on: [opened, synchronize]',
        '  drafts: true',
        '  preset: deep',
        '  paths: { include: ["src/**"], exclude: ["**/*.lock"] }',
        '  authors: { exclude: ["renovate[bot]"] }',
        '  max_inline_comments: 5',
        'gate: critical',
        'resolution: auto',
        'charges:',
        '  - every migration has a down step',
      ].join('\n'),
    );
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.config).toMatchObject({
      review: {
        on: ['opened', 'synchronize'],
        drafts: true,
        preset: 'deep',
        paths: { include: ['src/**'], exclude: ['**/*.lock'] },
        authors: { exclude: ['renovate[bot]'] },
        max_inline_comments: 5,
      },
      gate: 'critical',
      resolution: 'auto',
      charges: ['every migration has a down step'],
    });
    expect(parseRepoConfig(P, 'gate: charges').config).toMatchObject({
      review: { on: [], preset: 'standard' },
      resolution: 'suggest',
    });
  });

  it('warns about an unknown key and ignores it, naming only the key', () => {
    const result = parseRepoConfig(P, 'future_feature: {a: 1}\nreview:\n  on: []\n  new_knob: 3\n');
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      'Unknown setting `future_feature` was ignored.',
      'Unknown setting `review.new_knob` was ignored.',
    ]);
    expect(parseRepoConfig(P, 'a b c: 1\n').warnings[0]).toBe(
      'Unknown setting `a?b?c` was ignored.',
    );
  });

  it.each([
    ['broken YAML', 'review: [unclosed', 'it is not valid YAML.'],
    ['a list at the top', '- a\n- b\n', 'it is not a mapping of settings.'],
    ['a scalar at the top', 'just text', 'it is not a mapping of settings.'],
    ['duplicate keys', 'gate: neutral\ngate: critical\n', 'it is not valid YAML.'],
    [
      'a bad value',
      'gate: always\nreview:\n  preset: huge\n',
      'these settings are not valid: gate, review.preset.',
    ],
    [
      'a wrong type',
      'review:\n  drafts: "yes please"\n',
      'these settings are not valid: review.drafts.',
    ],
    ['a version this does not read', 'version: 2\n', 'these settings are not valid: version.'],
    [
      'too many charges',
      `charges:\n${Array.from({ length: 11 }, (_, i) => `  - c${i}`).join('\n')}\n`,
      'these settings are not valid: charges.',
    ],
  ])('a file with %s is the defaults and a note, not an error', (_name, text, reason) => {
    const result = parseRepoConfig(P, text);
    expect(result).toMatchObject({
      valid: false,
      config: DEFAULT_REPO_CONFIG,
      note: `\`${P}\` was not used: ${reason} The defaults apply.`,
    });
  });

  it('refuses a file over the cap, and one the caller could not read', () => {
    expect(parseRepoConfig(P, `a: ${'x'.repeat(CONFIG_MAX_BYTES)}`).note).toMatch(
      /larger than 32 KiB/,
    );
    expect(parseRepoConfig(P, 'gate: neutral', true).note).toMatch(/larger than 32 KiB/);
  });

  it('does not run YAML tags, and a bomb of aliases is refused', () => {
    expect(parseRepoConfig(P, 'gate: !!js/function "() => 1"\n').valid).toBe(false);
    const bomb = [
      'a: &a [x,x,x,x,x,x,x,x,x]',
      ...'bcdefghijkl'
        .split('')
        .map((k, i) => `${k}: &${k} [${Array(9).fill(`*${'abcdefghijk'[i]}`).join(',')}]`),
    ].join('\n');
    const started = Date.now();
    expect(parseRepoConfig(P, bomb).valid).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('writes nothing to the process, whatever tags or text the file holds', () => {
    const emitted: unknown[] = [];
    const original = process.emitWarning;
    process.emitWarning = ((warning: unknown) =>
      void emitted.push(warning)) as typeof process.emitWarning;
    try {
      for (const text of [
        'gate: !!js/function "() => 1"\n',
        '!;/f\nx: 1',
        'a: !custom {b: 1}\n',
        'x: !<tag:evil.example,2026:thing> y\n',
      ]) {
        parseRepoConfig(P, text);
      }
    } finally {
      process.emitWarning = original;
    }
    expect(emitted).toEqual([]);
  });

  it('never quotes the file in its note, whatever it says', () => {
    const secret = 'SECRET-TOKEN-ghs_abcdefghijklmnop';
    for (const text of [
      `gate: ${secret}`,
      `${secret}: [`,
      `review:\n  preset: ${secret}\n`,
      `- ${secret}`,
    ]) {
      const result = parseRepoConfig(P, text);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it('never throws on any text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (text) => {
        const result = parseRepoConfig(P, text);
        expect(typeof result.valid).toBe('boolean');
        if (!result.valid) expect(result.config).toEqual(DEFAULT_REPO_CONFIG);
      }),
      { numRuns: 500 },
    );
  });
});
