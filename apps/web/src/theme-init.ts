// Sets the theme before the app renders, so a person who chose light does not see a dark flash. A separate
// module because the strict CSP forbids an inline script.
import { parsePreference, resolveTheme, THEME_KEY } from './theme.ts';

try {
  const preference = parsePreference(localStorage.getItem(THEME_KEY));
  document.documentElement.dataset['theme'] = resolveTheme(
    preference,
    matchMedia('(prefers-color-scheme: light)').matches,
  );
} catch {
  // Storage can be blocked; the page stays dark, which is the default.
}
