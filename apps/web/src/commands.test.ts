import { describe, expect, it } from 'vitest';
import { COMMANDS, filterCommands, opensPalette } from './commands.ts';

const ids = (query: string) => filterCommands(query).map((c) => c.id);

describe('filterCommands', () => {
  it('lists everything, in order, for an empty query', () => {
    expect(ids('')).toEqual(COMMANDS.map((c) => c.id));
    expect(ids('   ')).toEqual(COMMANDS.map((c) => c.id));
  });
  it('finds by the start of a word in the label or a keyword', () => {
    expect(ids('prov')).toEqual(['providers']);
    expect(ids('logout')).toEqual(['sign-out']);
    expect(ids('dark')).toEqual(['theme']);
  });
  it('needs every word to match, in any order', () => {
    expect(ids('go prov')).toEqual(['providers']);
    expect(ids('providers go')).toEqual(['providers']);
    expect(ids('providers zzz')).toEqual([]);
  });
  it('ranks a label match above a keyword match', () => {
    // "sessions" is in Sessions' label and only a keyword ("reviews") of nothing else; "settings" label vs keyword.
    // "reviewer" is the label of one command and only a keyword of another.
    expect(ids('reviewer')).toEqual(['reviewer', 'settings']);
    expect(ids('s')[0]).toBe('sessions');
  });
  it('is case-insensitive and ignores punctuation', () => {
    expect(ids('PROV!')).toEqual(['providers']);
  });
});

describe('opensPalette', () => {
  const key = (over: Partial<Parameters<typeof opensPalette>[0]>) => ({
    key: 'k',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...over,
  });
  it('is Cmd+K or Ctrl+K and nothing else', () => {
    expect(opensPalette(key({ metaKey: true }))).toBe(true);
    expect(opensPalette(key({ ctrlKey: true }))).toBe(true);
    expect(opensPalette(key({ ctrlKey: true, key: 'K' }))).toBe(true);
    expect(opensPalette(key({}))).toBe(false);
    expect(opensPalette(key({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(opensPalette(key({ ctrlKey: true, key: 'j' }))).toBe(false);
  });
});
