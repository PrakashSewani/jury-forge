// Providers (v1-ui): add a provider, verify it, see its catalog, replace its key, disable or remove it. A key is
// typed once and never shown again; the page only ever learns whether one is stored.

import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ApiError } from '../api.ts';
import { Field, inputClass } from '../forms.tsx';
import { Modal } from '../modal.tsx';
import { providerErrorCopy } from '../provider-errors.ts';
import { useProviderActions, useProviders, useRefreshSummary } from '../providers-api.ts';
import {
  type AddForm,
  describeRefresh,
  formatWhen,
  KINDS,
  needsBaseUrl,
  needsKey,
  type ProviderKind,
  type ProviderView,
  validateAdd,
} from '../providers-model.ts';
import { buttonClass, Empty, ErrorState, Loading, PageHeading, quietButtonClass } from '../ui.tsx';

const EMPTY: AddForm = { kind: 'openai', name: '', base_url: '', api_key: '' };

function AddProvider({ onDone }: { onDone: () => void }) {
  const actions = useProviderActions();
  const [form, setForm] = useState<AddForm>(EMPTY);
  const [shown, setShown] = useState(false);
  const errors = shown ? validateAdd(form) : {};
  const set = <K extends keyof AddForm>(key: K, value: AddForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (Object.keys(validateAdd(form)).length > 0) return;
    actions.add.mutate(form, {
      onSuccess: (provider) => {
        // Check it straight away: the catalog is what a reviewer's model comes from.
        actions.verify.mutate(provider.id);
        setForm(EMPTY);
        setShown(false);
        onDone();
      },
    });
  };
  const kind = KINDS.find((k) => k.value === form.kind);
  return (
    <form
      onSubmit={submit}
      noValidate
      className="grid gap-4 rounded-lg border border-line bg-surface p-4"
      aria-label="Add a provider"
    >
      <h2 className="text-lg font-semibold">Add a provider</h2>
      <Field label="Kind" {...(kind === undefined ? {} : { hint: kind.hint })}>
        {({ id, describedBy }) => (
          <select
            id={id}
            aria-describedby={describedBy}
            className={inputClass}
            value={form.kind}
            onChange={(e) => set('kind', e.target.value as ProviderKind)}
          >
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Name" hint="Shown in lists, for example “OpenAI (work)”." error={errors.name}>
        {({ id, describedBy, invalid }) => (
          <input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            className={inputClass}
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
            autoComplete="off"
          />
        )}
      </Field>
      {needsBaseUrl(form.kind) ? (
        <Field
          label="Address"
          hint={
            form.kind === 'local'
              ? 'Where the server listens on your network, for example http://10.0.0.5:11434/v1.'
              : 'The HTTPS address of the API.'
          }
          error={errors.base_url}
        >
          {({ id, describedBy, invalid }) => (
            <input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              className={inputClass}
              value={form.base_url}
              onChange={(e) => set('base_url', e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
      ) : null}
      <Field
        label={needsKey(form.kind) ? 'API key' : 'API key (optional)'}
        hint="Stored encrypted and never shown again. Only models this provider lists can be used."
        error={errors.api_key}
      >
        {({ id, describedBy, invalid }) => (
          <input
            id={id}
            type="password"
            aria-describedby={describedBy}
            aria-invalid={invalid}
            className={inputClass}
            value={form.api_key}
            onChange={(e) => set('api_key', e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
      {actions.add.error instanceof ApiError ? <ErrorState error={actions.add.error} /> : null}
      <div className="flex flex-wrap gap-3">
        <button type="submit" className={buttonClass} disabled={actions.add.isPending}>
          {actions.add.isPending ? 'Adding…' : 'Add and check'}
        </button>
        <button type="button" className={quietButtonClass} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ProviderRow({ provider }: { provider: ProviderView }) {
  const actions = useProviderActions();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const now = new Date();
  const busy =
    actions.verify.isPending ||
    actions.refresh.isPending ||
    actions.patch.isPending ||
    actions.remove.isPending;
  const error = [
    actions.verify.error,
    actions.refresh.error,
    actions.patch.error,
    actions.remove.error,
  ].find((e) => e instanceof ApiError);
  const refreshed = useRefreshSummary(provider.id);
  const disabled = provider.status === 'disabled';
  return (
    <li className="grid gap-3 rounded-lg border border-line bg-surface p-4" data-testid="provider">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-lg font-semibold">
          <Link to="/providers/$id" params={{ id: provider.id }} className="text-accent underline">
            {provider.name}
          </Link>
        </h3>
        <span className="text-muted">
          {KINDS.find((k) => k.value === provider.kind)?.label ?? provider.kind}
        </span>
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <div>
          <dt className="inline text-muted">Address: </dt>
          <dd className="inline break-all">{provider.base_url}</dd>
        </div>
        <div>
          <dt className="inline text-muted">Key: </dt>
          <dd className="inline">{provider.has_key ? 'stored (hidden)' : 'none'}</dd>
        </div>
        <div>
          <dt className="inline text-muted">Status: </dt>
          <dd className="inline">{disabled ? 'disabled' : 'active'}</dd>
        </div>
        <div>
          <dt className="inline text-muted">Last checked: </dt>
          <dd className="inline">{formatWhen(provider.last_verified_at, now)}</dd>
        </div>
        <div>
          <dt className="inline text-muted">Models: </dt>
          <dd className="inline">
            {provider.models.available} available
            {provider.models.deprecated > 0
              ? `, ${provider.models.deprecated} no longer offered`
              : ''}
          </dd>
        </div>
        <div>
          <dt className="inline text-muted">Catalog: </dt>
          <dd className="inline">
            {provider.catalog.freshness === 'never'
              ? 'not fetched yet'
              : `${provider.catalog.freshness}, fetched ${formatWhen(provider.catalog.fetched_at, now)}`}
          </dd>
        </div>
      </dl>
      {provider.plain_http ? (
        <p role="note" className="rounded-md border border-line p-3 text-sm">
          This server is reached over plain HTTP: code and prompts cross your network unencrypted.
        </p>
      ) : null}
      {provider.catalog.last_error === null ? null : (
        <p className="text-sm text-danger">
          The last refresh failed: {providerErrorCopy(provider.catalog.last_error)}
        </p>
      )}
      {refreshed === null ? null : (
        <p role="status" className="text-sm">
          {describeRefresh(refreshed)}
        </p>
      )}
      {error instanceof ApiError ? <ErrorState error={error} /> : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={quietButtonClass}
          disabled={busy}
          onClick={() => actions.verify.mutate(provider.id)}
        >
          Verify
        </button>
        <button
          type="button"
          className={quietButtonClass}
          disabled={busy}
          onClick={() => actions.refresh.mutate(provider.id)}
        >
          Refresh models
        </button>
        <button
          type="button"
          className={quietButtonClass}
          disabled={busy}
          onClick={() =>
            actions.patch.mutate({
              id: provider.id,
              change: { status: disabled ? 'active' : 'disabled' },
            })
          }
        >
          {disabled ? 'Enable' : 'Disable'}
        </button>
        <button
          type="button"
          className={quietButtonClass}
          disabled={busy}
          onClick={() => setConfirmRemove(true)}
        >
          Remove
        </button>
      </div>
      <Modal
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        label={`Remove ${provider.name}`}
        className="m-auto w-[min(28rem,calc(100vw-1.5rem))] rounded-xl border border-line bg-surface p-5 text-ink"
      >
        <h2 className="text-lg font-semibold">Remove {provider.name}?</h2>
        <p className="mt-2 text-muted">
          Its key and its model list are deleted. A reviewer that uses one of its models will have
          no model until you choose another. This needs a fresh sign-in with GitHub.
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              setConfirmRemove(false);
              actions.remove.mutate(provider.id);
            }}
          >
            Remove it
          </button>
          <button
            type="button"
            className={quietButtonClass}
            onClick={() => setConfirmRemove(false)}
          >
            Keep it
          </button>
        </div>
      </Modal>
    </li>
  );
}

export function Providers() {
  const providers = useProviders();
  const [adding, setAdding] = useState(false);
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageHeading>Providers</PageHeading>
        {adding ? null : (
          <button type="button" className={buttonClass} onClick={() => setAdding(true)}>
            Add a provider
          </button>
        )}
      </div>
      <p className="text-muted">
        A provider is a model service Jury Forge may send code to. Reviewers can use only models a
        provider lists; a model is never typed in by hand.
      </p>
      {adding ? <AddProvider onDone={() => setAdding(false)} /> : null}
      {providers.isPending ? <Loading label="Loading providers" /> : null}
      {providers.error instanceof ApiError ? (
        <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />
      ) : null}
      {providers.data?.length === 0 && !adding ? (
        <Empty title="No provider yet">
          Add one to let reviewers read pull requests. You need the provider’s API key; a local
          server may need none.
        </Empty>
      ) : null}
      {providers.data === undefined || providers.data.length === 0 ? null : (
        <ul className="grid gap-4" aria-label="Providers">
          {providers.data.map((p) => (
            <ProviderRow key={p.id} provider={p} />
          ))}
        </ul>
      )}
    </div>
  );
}
