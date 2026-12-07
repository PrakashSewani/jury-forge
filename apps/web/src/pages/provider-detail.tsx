// One provider: its model catalog (v1-ui: ID, context, max output, price, endpoints, source, status), and the key
// replacement. No model is ever typed in; this is the list a reviewer chooses from.

import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ApiError } from '../api.ts';
import { Field, inputClass } from '../forms.tsx';
import { useModels, useProvider, useProviderActions } from '../providers-api.ts';
import { formatPrice, formatTokens, KINDS, PRICING_SOURCE } from '../providers-model.ts';
import { buttonClass, Empty, ErrorState, Loading, PageHeading } from '../ui.tsx';

export function ProviderDetail({ id }: { id: string }) {
  const provider = useProvider(id);
  const models = useModels(id);
  const actions = useProviderActions();
  const [key, setKey] = useState('');
  const [shown, setShown] = useState(false);

  const rotate = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (key === '') return;
    actions.patch.mutate(
      { id, change: { api_key: key } },
      {
        onSuccess: () => {
          setKey('');
          setShown(false);
        },
      },
    );
  };

  if (provider.isPending) return <Loading label="Loading the provider" />;
  if (provider.error instanceof ApiError)
    return <ErrorState error={provider.error} onRetry={() => void provider.refetch()} />;
  const p = provider.data;
  if (p === undefined) return null;
  return (
    <div className="grid gap-6">
      <p>
        <Link to="/providers" className="text-accent underline">
          ← All providers
        </Link>
      </p>
      <PageHeading>{p.name}</PageHeading>
      <p className="text-muted">
        {KINDS.find((k) => k.value === p.kind)?.label ?? p.kind} ·{' '}
        <span className="break-all">{p.base_url}</span>
      </p>

      <section aria-labelledby="models-h" className="grid gap-3">
        <h2 id="models-h" className="text-lg font-semibold">
          Models
        </h2>
        {models.isPending ? <Loading label="Loading models" /> : null}
        {models.error instanceof ApiError ? (
          <ErrorState error={models.error} onRetry={() => void models.refetch()} />
        ) : null}
        {models.data?.length === 0 ? (
          <Empty title="No models yet">Verify the provider to fetch its model list.</Empty>
        ) : null}
        {models.data === undefined || models.data.length === 0 ? null : (
          <section
            aria-label={`Models of ${p.name}, scrolls sideways`}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls must be reachable by keyboard
            tabIndex={0}
            className="overflow-x-auto rounded-lg border border-line"
          >
            <table className="w-full min-w-[40rem] text-left text-sm">
              <caption className="sr-only">Models offered by {p.name}</caption>
              <thead className="bg-surface">
                <tr>
                  <th scope="col" className="p-3">
                    Model
                  </th>
                  <th scope="col" className="p-3">
                    Context
                  </th>
                  <th scope="col" className="p-3">
                    Max output
                  </th>
                  <th scope="col" className="p-3">
                    Price
                  </th>
                  <th scope="col" className="p-3">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {models.data.map((m) => (
                  <tr key={m.model_id} className="border-t border-line align-top">
                    <th scope="row" className="p-3 font-medium">
                      <span className="break-all">{m.model_id}</span>
                      {m.display_name === null || m.display_name === m.model_id ? null : (
                        <span className="block font-normal text-muted">{m.display_name}</span>
                      )}
                    </th>
                    <td className="p-3">{formatTokens(m.context_window)}</td>
                    <td className="p-3">{formatTokens(m.max_output)}</td>
                    <td className="p-3">
                      {formatPrice(m.input_price, m.output_price)}
                      <span className="block text-muted">{PRICING_SOURCE[m.pricing_source]}</span>
                    </td>
                    <td className="p-3">
                      {m.status === 'available' ? 'available' : 'no longer offered'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </section>

      <section aria-labelledby="key-h" className="grid gap-3">
        <h2 id="key-h" className="text-lg font-semibold">
          Replace the key
        </h2>
        <form onSubmit={rotate} noValidate className="grid max-w-md gap-3">
          <Field
            label="New API key"
            hint="The old key is destroyed. This needs a fresh sign-in with GitHub."
            error={shown && key === '' ? 'Paste the new key.' : undefined}
          >
            {({ id: fid, describedBy, invalid }) => (
              <input
                id={fid}
                type="password"
                aria-describedby={describedBy}
                aria-invalid={invalid}
                className={inputClass}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
          {actions.patch.error instanceof ApiError ? (
            <ErrorState error={actions.patch.error} />
          ) : null}
          {actions.patch.isSuccess && key === '' && !shown ? (
            <p role="status">The key was replaced.</p>
          ) : null}
          <div>
            <button type="submit" className={buttonClass} disabled={actions.patch.isPending}>
              {actions.patch.isPending ? 'Replacing…' : 'Replace key'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
