// The routes of the shell. Overview shows who is signed in; the others are the pages WP 1-41 to 1-43 fill, each
// with its own honest empty state until then.

import { Link } from '@tanstack/react-router';
import type { SessionUser } from '../session.ts';
import { Empty, PageHeading } from '../ui.tsx';

export function Overview({ user }: { user: SessionUser }) {
  return (
    <div className="grid gap-6">
      <PageHeading>Overview</PageHeading>
      <p>
        Signed in as <strong>{user.name ?? user.login}</strong>.
      </p>
      <Empty title="Nothing to show yet">
        Readiness, active sessions, and recent reviews appear here as the instance is used. Open the
        command palette with <kbd className="rounded border border-line px-1.5">Ctrl K</kbd> to move
        around.
      </Empty>
    </div>
  );
}

function Later({ title, children }: { title: string; children: string }) {
  return (
    <div className="grid gap-6">
      <PageHeading>{title}</PageHeading>
      <Empty title={`${title} are not on this page yet`}>{children}</Empty>
    </div>
  );
}

export const Sessions = () => (
  <Later title="Sessions">
    The list of reviewed pull requests arrives with the next build step.
  </Later>
);
export const Providers = () => (
  <Later title="Providers">
    Adding and checking model providers moves here from /setup in the next build step.
  </Later>
);
export const Settings = () => (
  <Later title="Settings">
    Caps, retention, and the reviewer’s model arrive in a later build step.
  </Later>
);

export function NotFound() {
  return (
    <div className="grid gap-6">
      <PageHeading>Page not found</PageHeading>
      <p className="text-muted">There is nothing at this address.</p>
      <p>
        <Link to="/" className="text-accent underline">
          Go to Overview
        </Link>
      </p>
    </div>
  );
}
