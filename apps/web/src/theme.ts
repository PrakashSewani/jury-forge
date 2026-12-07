// Dark first, with a light and a system choice (v1-ui spec). The preference is kept in this browser only.

export type ThemePreference = 'dark' | 'light' | 'system';
export type Theme = 'dark' | 'light';

export const THEME_KEY = 'jury-forge.theme';

export function parsePreference(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'system' || value === 'dark' ? value : 'dark';
}

export function resolveTheme(preference: ThemePreference, systemPrefersLight: boolean): Theme {
  if (preference === 'system') return systemPrefersLight ? 'light' : 'dark';
  return preference;
}

/** The next preference when the person flips the theme: dark, light, system, and round again. */
export function nextPreference(preference: ThemePreference): ThemePreference {
  return preference === 'dark' ? 'light' : preference === 'light' ? 'system' : 'dark';
}
