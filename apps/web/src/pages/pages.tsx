// The routes of the shell. Overview shows who is signed in; the others are the pages WP 1-41 to 1-43 fill, each
// with its own honest empty state until then.

import { Link } from '@tanstack/react-router';
import type { SessionUser } from '../session.ts';
import { nextStep } from '../setup-model.ts';
import { Empty, Loading, PageHeading } from '../ui.tsx';
import { useSetupState } from './setup.tsx';

export function Overview({ user }: { user: SessionUser }) {
  const setup = useSetupState();
  const next = nextStep(setup.steps);
  return (
    <div className="grid gap-6">
      <PageHeading>Overview</PageHeading>
      <p>
        Signed in as <strong>{user.name ?? user.login}</strong>.
      </p>
      {setup.loading ? (
        <Loading label="Checking setup" />
      ) : next === null ? (
        <p role="status">Setup is complete.</p>
      ) : (
        <section className="rounded-lg border border-line bg-surface p-4" aria-label="Setup">
          <h2 className="text-lg font-semibold">Finish setting up</h2>
          <p className="mt-1 text-muted">Next: {next.title.toLowerCase()}.</p>
          <p className="mt-3">
            <Link to="/setup" className="text-accent underline">
              Open the setup checklist
            </Link>
          </p>
        </section>
      )}
      <Empty title="Nothing to show yet">
        Active sessions and recent reviews appear here as the instance is used. Open the command
        palette with <kbd className="rounded border border-line px-1.5">Ctrl K</kbd> to move around.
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
