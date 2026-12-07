import { buttonClass, PageHeading } from '../ui.tsx';

export function SignIn() {
  return (
    <main id="main" className="mx-auto grid min-h-screen max-w-md content-center gap-4 p-6">
      <PageHeading>Jury Forge</PageHeading>
      <p className="text-muted">
        A code-review jury that runs on your own infrastructure. Sign in with the GitHub account
        that owns this instance.
      </p>
      <div className="flex flex-wrap gap-3">
        <a className={buttonClass} href="/api/auth/github">
          Sign in with GitHub
        </a>
      </div>
      <p className="text-muted">
        New instance?{' '}
        <a className="text-accent underline" href="/setup">
          Start setup
        </a>
        .
      </p>
    </main>
  );
}
