// The command palette's commands and how a query finds them (v1-ui spec: "Command palette (Cmd/Ctrl+K) for
// navigation and actions"). Pure, so it is tested without a browser.

export interface Command {
  id: string;
  label: string;
  /** Extra words that find it. */
  keywords: string[];
  /** A route inside the app (relative to its base), or an action the shell handles. */
  to?: string;
  action?: 'toggle_theme' | 'sign_out';
}

export const COMMANDS: readonly Command[] = [
  {
    id: 'overview',
    label: 'Go to Overview',
    keywords: ['home', 'dashboard', 'readiness'],
    to: '/',
  },
  {
    id: 'sessions',
    label: 'Go to Sessions',
    keywords: ['reviews', 'pull requests', 'inbox', 'prs'],
    to: '/sessions',
  },
  {
    id: 'setup',
    label: 'Go to Setup',
    keywords: ['install', 'github', 'webhook', 'checklist', 'first run'],
    to: '/setup',
  },
  {
    id: 'providers',
    label: 'Go to Providers',
    keywords: ['models', 'keys', 'openai', 'anthropic', 'catalog'],
    to: '/providers',
  },
  {
    id: 'reviewer',
    label: 'Go to Reviewer',
    keywords: ['model', 'instructions', 'try', 'dry run', 'jury'],
    to: '/reviewer',
  },
  {
    id: 'settings',
    label: 'Go to Settings',
    keywords: ['caps', 'retention', 'reviewer', 'preferences'],
    to: '/settings',
  },
  {
    id: 'theme',
    label: 'Switch theme',
    keywords: ['dark', 'light', 'appearance'],
    action: 'toggle_theme',
  },
  { id: 'sign-out', label: 'Sign out', keywords: ['logout', 'log out'], action: 'sign_out' },
];

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * The commands a query finds, best first. Every word of the query must start a word of the label or a keyword;
 * a match in the label ranks above one in a keyword, and a tie keeps the list's order.
 */
export function filterCommands(query: string, commands: readonly Command[] = COMMANDS): Command[] {
  const terms = words(query);
  if (terms.length === 0) return [...commands];
  const scored: { command: Command; score: number; index: number }[] = [];
  commands.forEach((command, index) => {
    const label = words(command.label);
    const extra = command.keywords.flatMap(words);
    let score = 0;
    for (const term of terms) {
      if (label.some((w) => w.startsWith(term))) score += 2;
      else if (extra.some((w) => w.startsWith(term))) score += 1;
      else return;
    }
    scored.push({ command, score, index });
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((s) => s.command);
}

/** Whether a key event opens the palette: Cmd+K on a Mac, Ctrl+K elsewhere. */
export function opensPalette(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): boolean {
  return event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey;
}
