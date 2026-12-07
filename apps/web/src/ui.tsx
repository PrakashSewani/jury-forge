// The four states every screen has (v1-ui: loading, empty, error, data), and the few shared pieces.

import { type ReactNode, useEffect, useRef } from 'react';
import type { ApiError } from './api.ts';
import { describeProblem } from './errors.ts';
import { confirmWithGitHub } from './reauth.ts';

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <p role="status" className="flex min-h-11 items-center gap-3 text-muted">
      <span
        aria-hidden="true"
        className="inline-block size-4 animate-spin rounded-full border-2 border-line border-t-accent"
      />
      {label}…
    </p>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="rounded-lg border border-dashed border-line p-6" aria-label={title}>
      <h2 className="text-lg font-semibold">{title}</h2>
      {children === undefined ? null : <div className="mt-2 text-muted">{children}</div>}
    </section>
  );
}

export function ErrorState({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  const copy = describeProblem(error.problem);
  return (
    <section role="alert" className="rounded-lg border border-line bg-surface p-6">
      <h2 className="text-lg font-semibold text-danger">{copy.title}</h2>
      <p className="mt-2">{copy.body}</p>
      <div className="mt-4 flex flex-wrap gap-3">
        {copy.action === 'sign_in' ? (
          <a className={buttonClass} href="/api/auth/github">
            Sign in with GitHub
          </a>
        ) : null}
        {copy.action === 'reauthenticate' ? (
          <button type="button" className={buttonClass} onClick={() => void confirmWithGitHub()}>
            Confirm with GitHub
          </button>
        ) : null}
        {copy.action === 'retry' && onRetry !== undefined ? (
          <button type="button" className={buttonClass} onClick={onRetry}>
            Try again
          </button>
        ) : null}
      </div>
    </section>
  );
}

/** A 44 px target (v1-ui). */
export const buttonClass =
  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md bg-accent px-4 font-medium text-on-accent hover:opacity-90';
export const quietButtonClass =
  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-line bg-surface px-3 text-ink hover:bg-surface-2';

// The first page of a visit keeps the browser's own focus order (so the skip link is the first Tab stop); every
// page after a navigation takes focus on its heading, so a keyboard or screen-reader user starts there.
let firstPage = true;

export function PageHeading({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (firstPage) firstPage = false;
    else ref.current?.focus();
  }, []);
  return (
    <h1 ref={ref} id="page-heading" tabIndex={-1} className="text-2xl font-semibold outline-none">
      {children}
    </h1>
  );
}
