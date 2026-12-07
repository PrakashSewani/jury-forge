// Setup, after the owner has signed in (first-run-setup stages 2 to 5): the checklist of what is done and what is
// next, with the controls for the GitHub steps. The steps before the claim (the setup token, the address, creating the
// GitHub App, the claim itself) happen on this machine's own setup page, which is linked below.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ApiError, api } from '../api.ts';
import { useProviders } from '../providers-api.ts';
import { useReviewer } from '../reviewer-api.ts';
import {
  checklist,
  type InstallationsView,
  nextStep,
  type Step,
  type WebhookView,
} from '../setup-model.ts';
import { buttonClass, Empty, ErrorState, Loading, PageHeading, quietButtonClass } from '../ui.tsx';

const ok = <T,>(p: Promise<T>): Promise<T | null> =>
  p.catch((error: unknown) => {
    // A failed read is shown as "could not be read" on its step, not as a page-wide failure.
    if (error instanceof ApiError && error.problem.status === 401) throw error;
    return null;
  });

export function useSetupState() {
  const installations = useQuery({
    queryKey: ['setup', 'installations'],
    retry: false,
    queryFn: () => ok(api<InstallationsView>('/api/setup/installations')),
  });
  const webhook = useQuery({
    queryKey: ['setup', 'webhook'],
    retry: false,
    queryFn: () => ok(api<WebhookView>('/api/setup/webhook-test')),
  });
  const providers = useProviders();
  const reviewer = useReviewer();
  const steps = checklist({
    installations: installations.data ?? null,
    webhook: webhook.data ?? null,
    providers: providers.data
      ? {
          count: providers.data.length,
          verified: providers.data.filter((p) => p.last_verified_at !== null).length,
        }
      : null,
    reviewer: reviewer.data ? { configured: reviewer.data.reviewer?.version?.model != null } : null,
  });
  const loading =
    installations.isPending || webhook.isPending || providers.isPending || reviewer.isPending;
  return { installations, webhook, providers, steps, loading };
}

const BADGE: Record<Step['state'], string> = {
  done: 'Done',
  next: 'Next',
  waiting: 'Waiting',
  unknown: 'Unknown',
};

export function SetupProgress({ steps }: { steps: Step[] }) {
  return (
    <ol className="grid gap-3" aria-label="Setup steps">
      {steps.map((step, index) => (
        <li key={step.id} className="grid gap-1 rounded-lg border border-line bg-surface p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-semibold">
              {index + 1}. {step.title}
            </h3>
            <span className={step.state === 'done' ? 'text-muted' : 'font-medium'}>
              {BADGE[step.state]}
            </span>
          </div>
          <p className="text-muted">{step.summary}</p>
        </li>
      ))}
    </ol>
  );
}

export function Setup() {
  const client = useQueryClient();
  const state = useSetupState();
  const select = useMutation({
    mutationFn: (installationId: number) =>
      api('/api/setup/installation', { method: 'POST', body: { installation_id: installationId } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['setup'] }),
  });
  const test = useMutation({
    mutationFn: () => api('/api/setup/webhook-test', { method: 'POST', body: {} }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['setup', 'webhook'] }),
  });
  const installs = state.installations.data ?? null;
  const next = nextStep(state.steps);

  return (
    <div className="grid gap-6">
      <PageHeading>Setup</PageHeading>
      {state.loading ? <Loading label="Checking setup" /> : null}
      {state.loading ? null : (
        <>
          <p className="text-muted">
            {next === null
              ? 'Setup is complete. Request a review from a pull request to try it.'
              : `Next: ${next.title.toLowerCase()}.`}
          </p>
          <SetupProgress steps={state.steps} />

          {installs === null ? null : (
            <section aria-labelledby="inst-h" className="grid gap-3">
              <h2 id="inst-h" className="text-lg font-semibold">
                GitHub installation
              </h2>
              {installs.installations.length === 0 ? (
                <Empty title="The GitHub App is not installed anywhere yet">
                  <a className="text-accent underline" href={installs.install_url} rel="noreferrer">
                    Install it on GitHub
                  </a>
                  , then come back and reload.
                </Empty>
              ) : (
                <ul className="grid gap-2" aria-label="Installations">
                  {installs.installations.map((i) => (
                    <li
                      key={i.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line p-3"
                    >
                      <span>
                        <strong>{i.account}</strong>{' '}
                        <span className="text-muted">
                          ({i.account_type === 'organization' ? 'organisation' : 'personal account'}
                          ,{' '}
                          {i.repository_selection === 'all'
                            ? 'all repositories'
                            : 'selected repositories'}
                          {i.suspended ? ', suspended' : ''})
                        </span>
                      </span>
                      {installs.selected?.id === i.id ? (
                        <span className="text-muted">Chosen</span>
                      ) : (
                        <button
                          type="button"
                          className={quietButtonClass}
                          disabled={i.suspended || select.isPending}
                          onClick={() => select.mutate(i.id)}
                          aria-label={`Use this one for ${i.account}`}
                        >
                          Use this one
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {select.error instanceof ApiError ? <ErrorState error={select.error} /> : null}
            </section>
          )}

          {state.webhook.data == null ? null : (
            <section aria-labelledby="hook-h" className="grid gap-3">
              <h2 id="hook-h" className="text-lg font-semibold">
                GitHub to this instance
              </h2>
              <p className="text-muted break-all">
                GitHub sends events to{' '}
                {state.webhook.data.webhook_url ?? 'this instance (the address is not set yet)'}.
              </p>
              {state.webhook.data.front_proof !== null && !state.webhook.data.front_proof.ok ? (
                <p role="alert">
                  GitHub’s webhook settings do not point at this instance yet. Check them on GitHub.
                </p>
              ) : null}
              <div>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={test.isPending}
                  onClick={() => test.mutate()}
                >
                  {test.isPending ? 'Asking GitHub…' : 'Send a test event'}
                </button>
              </div>
              {test.isSuccess ? (
                <p role="status">Asked. It can take a few seconds; reload to see the result.</p>
              ) : null}
              {test.error instanceof ApiError ? <ErrorState error={test.error} /> : null}
            </section>
          )}

          <section aria-labelledby="prov-h" className="grid gap-3">
            <h2 id="prov-h" className="text-lg font-semibold">
              Model providers
            </h2>
            <p>
              <Link to="/providers" className="text-accent underline">
                Open Providers
              </Link>{' '}
              to add one, check it, and see its models.
            </p>
          </section>
          <section aria-labelledby="rev-h" className="grid gap-3">
            <h2 id="rev-h" className="text-lg font-semibold">
              Reviewer
            </h2>
            <p>
              <Link to="/reviewer" className="text-accent underline">
                Open Reviewer
              </Link>{' '}
              to choose its model, run the model’s capability check, and try it on a pull request.
            </p>
          </section>
          <p className="text-muted">
            Before you have signed in, setup happens on the machine that runs Jury Forge, at{' '}
            <code>http://localhost:8080/setup</code>: the setup token, the public address, creating
            the GitHub App, and claiming the instance.
          </p>
        </>
      )}
    </div>
  );
}
