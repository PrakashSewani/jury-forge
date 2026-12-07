// The shell: a sidebar at `lg`, a top bar and a slide-over below it (v1-ui), a skip link, landmarks, the command
// palette, and the theme switch. Focus moves to the page heading on every navigation.

import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api.ts';
import type { Command } from './commands.ts';
import { opensPalette } from './commands.ts';
import { Modal } from './modal.tsx';
import { CommandPalette } from './palette.tsx';
import type { SessionUser } from './session.ts';
import {
  nextPreference,
  parsePreference,
  resolveTheme,
  THEME_KEY,
  type ThemePreference,
} from './theme.ts';
import { quietButtonClass } from './ui.tsx';

export const NAV = [
  { to: '/', label: 'Overview' },
  { to: '/sessions', label: 'Sessions' },
  { to: '/setup', label: 'Setup' },
  { to: '/providers', label: 'Providers' },
  { to: '/reviewer', label: 'Reviewer' },
  { to: '/settings', label: 'Settings' },
] as const;

function useTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      return parsePreference(localStorage.getItem(THEME_KEY));
    } catch {
      return 'dark';
    }
  });
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      document.documentElement.dataset['theme'] = resolveTheme(preference, media.matches);
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [preference]);
  const flip = useCallback(() => {
    const next = nextPreference(preference);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Storage can be blocked; the choice then lasts until reload.
    }
    setPreference(next);
  }, [preference]);
  return { preference, flip };
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <ul className="grid gap-1">
      {NAV.map((item) => (
        <li key={item.to}>
          <Link
            to={item.to}
            {...(onNavigate === undefined ? {} : { onClick: onNavigate })}
            activeOptions={{ exact: item.to === '/' }}
            className="flex min-h-11 items-center rounded-md px-3 text-ink hover:bg-surface-2"
            activeProps={{ className: 'bg-surface-2 font-semibold', 'aria-current': 'page' }}
          >
            {item.label}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function Shell({ user }: { user: SessionUser }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const theme = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (opensPalette(event)) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const signOut = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['session'] });
    }
  };

  const run = (command: Command) => {
    if (command.to !== undefined) void navigate({ to: command.to });
    else if (command.action === 'toggle_theme') theme.flip();
    else if (command.action === 'sign_out') void signOut();
  };

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[16rem_1fr]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-accent focus:px-4 focus:py-3 focus:text-on-accent"
      >
        Skip to content
      </a>

      <aside className="hidden border-r border-line bg-surface p-4 lg:block">
        <div className="mb-6 px-3 text-lg font-semibold">Jury Forge</div>
        <nav aria-label="Primary">
          <NavLinks />
        </nav>
      </aside>

      <div className="min-w-0">
        <header className="flex items-center gap-2 border-b border-line bg-surface px-3 py-2">
          <button
            type="button"
            className={`${quietButtonClass} lg:hidden`}
            aria-label="Open menu"
            onClick={() => setMenuOpen(true)}
          >
            <span aria-hidden="true">☰</span>
          </button>
          <span className="hidden font-semibold sm:inline lg:hidden">Jury Forge</span>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              className={quietButtonClass}
              onClick={() => setPaletteOpen(true)}
              aria-keyshortcuts="Control+K Meta+K"
            >
              <span className="sr-only sm:not-sr-only">Commands</span>
              <span aria-hidden="true" className="sm:hidden">
                ⌘
              </span>
              <kbd className="ml-2 hidden rounded border border-line px-1.5 text-xs text-muted sm:inline">
                Ctrl K
              </kbd>
            </button>
            <button
              type="button"
              className={quietButtonClass}
              onClick={theme.flip}
              aria-label={`Theme: ${theme.preference}. Switch theme`}
            >
              {theme.preference === 'dark'
                ? 'Dark'
                : theme.preference === 'light'
                  ? 'Light'
                  : 'Auto'}
            </button>
            <span className="hidden text-muted sm:inline" data-testid="who">
              {user.login}
            </span>
            <button type="button" className={quietButtonClass} onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="mx-auto max-w-5xl p-4 outline-none sm:p-6">
          <Outlet />
        </main>
      </div>

      <Modal
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        label="Menu"
        className="m-0 h-full max-h-none w-72 max-w-[85vw] border-r border-line bg-surface p-4 text-ink"
      >
        <div className="mb-4 flex items-center justify-between">
          <span className="px-3 text-lg font-semibold">Jury Forge</span>
          <button
            type="button"
            className={quietButtonClass}
            aria-label="Close menu"
            onClick={() => setMenuOpen(false)}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
        <nav aria-label="Primary (menu)">
          <NavLinks onNavigate={() => setMenuOpen(false)} />
        </nav>
      </Modal>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onRun={run} />
    </div>
  );
}
