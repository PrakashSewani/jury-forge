import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bodyHash, decideAnswer, mentionsApp } from './message-versions.ts';

describe('bodyHash', () => {
  it('is the SHA-256 of the body exactly, so any change to it is another version', () => {
    expect(bodyHash('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(bodyHash('a')).toBe(bodyHash('a'));
    expect(bodyHash('a')).not.toBe(bodyHash('a '));
    expect(bodyHash('a\n')).not.toBe(bodyHash('a\r\n'));
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => (a === b) === (bodyHash(a) === bodyHash(b))),
      { numRuns: 300 },
    );
  });
});

describe('mentionsApp', () => {
  it.each([
    ['@jury-forge please look', true],
    ['hey @Jury-Forge[bot], thoughts?', true],
    ['(@jury-forge)', true],
    ['@jury-forge', true],
    ['cc @jury-forge.', true],
    ['@jury-forge-fan please', false],
    ['@jury-forger', false],
    ['mail me at someone@jury-forge', false],
    ['jury-forge without an at sign', false],
    ['@jury', false],
    ['', false],
  ])('%j gives %s', (body, expected) => {
    expect(mentionsApp(body, 'jury-forge')).toBe(expected);
  });
  it('treats a slug with regex characters as plain text', () => {
    expect(mentionsApp('@a.b', 'a.b')).toBe(true);
    expect(mentionsApp('@axb', 'a.b')).toBe(false);
    expect(() => mentionsApp('x', '(((')).not.toThrow();
  });
});

describe('decideAnswer', () => {
  const f = (over: Partial<Parameters<typeof decideAnswer>[0]> = {}) =>
    decideAnswer({
      answered: false,
      first: true,
      mentionsApp: false,
      threadWaiting: false,
      ...over,
    });
  it('answers a first version', () => {
    expect(f()).toBe('answer');
  });
  it('never answers a version twice, whatever else is true', () => {
    for (const first of [true, false])
      for (const m of [true, false])
        for (const w of [true, false]) {
          expect(f({ answered: true, first, mentionsApp: m, threadWaiting: w })).toBe(
            'already_answered',
          );
        }
  });
  it('answers an edit only if it mentions the App or the thread is still waiting', () => {
    expect(f({ first: false })).toBe('edit_without_mention');
    expect(f({ first: false, mentionsApp: true })).toBe('answer');
    expect(f({ first: false, threadWaiting: true })).toBe('answer');
  });
  it('property: an unanswered edit with neither a mention nor a wait is never answered', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (m, w) => {
        const d = f({ first: false, mentionsApp: m, threadWaiting: w });
        expect(d === 'answer').toBe(m || w);
      }),
    );
  });
});
