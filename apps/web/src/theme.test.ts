import { describe, expect, it } from 'vitest';
import { nextPreference, parsePreference, resolveTheme } from './theme.ts';

describe('theme', () => {
  it('defaults to dark for anything it does not know', () => {
    for (const value of [null, undefined, '', 'blue', 'LIGHT'])
      expect(parsePreference(value)).toBe('dark');
    for (const value of ['dark', 'light', 'system'] as const)
      expect(parsePreference(value)).toBe(value);
  });
  it('follows the system only when asked to', () => {
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('light', false)).toBe('light');
  });
  it('cycles through all three and back', () => {
    expect(nextPreference('dark')).toBe('light');
    expect(nextPreference('light')).toBe('system');
    expect(nextPreference('system')).toBe('dark');
  });
});
