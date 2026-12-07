// Settings (v1-ui): how long raw artefacts are kept, and the limits that are fixed by design, stated plainly.

import { type FormEvent, useEffect, useState } from 'react';
import { ApiError } from '../api.ts';
import { Field, inputClass } from '../forms.tsx';
import { formatWhen } from '../providers-model.ts';
import { useSaveSettings, useSettings } from '../reviewer-api.ts';
import { daysWords, validateDays } from '../reviewer-model.ts';
import { buttonClass, ErrorState, Loading, PageHeading } from '../ui.tsx';

export function Settings() {
  const settings = useSettings();
  const save = useSaveSettings();
  const [days, setDays] = useState('');
  const [shown, setShown] = useState(false);
  const saved = settings.data?.artefact_days;
  useEffect(() => {
    if (saved !== undefined) setDays(String(saved));
  }, [saved]);
  if (settings.isPending) return <Loading label="Loading settings" />;
  if (settings.error instanceof ApiError)
    return <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />;
  const data = settings.data;
  if (data === undefined) return null;
  const problem = shown ? validateDays(days) : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (validateDays(days) !== undefined) return;
    save.mutate(Number(days.trim()));
  };
  return (
    <div className="grid gap-6">
      <PageHeading>Settings</PageHeading>
      <form
        onSubmit={submit}
        noValidate
        className="grid max-w-xl gap-4 rounded-lg border border-line bg-surface p-4"
        aria-label="Retention"
      >
        <h2 className="text-lg font-semibold">Retention</h2>
        <Field
          label="Keep raw data for (days)"
          hint={`Stored diffs and the model’s requests and responses are deleted after this long. Findings and the audit log are kept. Now: ${daysWords(data.artefact_days)}${data.version === null ? ' (the default)' : data.updated_by === null ? '' : `, set by ${data.updated_by} ${formatWhen(data.updated_at, new Date())}`}. A change applies to what is stored from then on.`}
          error={problem}
        >
          {({ id, describedBy, invalid }) => (
            <input
              id={id}
              inputMode="numeric"
              aria-describedby={describedBy}
              aria-invalid={invalid}
              className={`${inputClass} w-32`}
              value={days}
              onChange={(e) => setDays(e.target.value)}
              autoComplete="off"
            />
          )}
        </Field>
        {save.error instanceof ApiError ? <ErrorState error={save.error} /> : null}
        {save.isSuccess ? (
          <p role="status">{save.data.changed ? 'Saved.' : 'Nothing changed.'}</p>
        ) : null}
        <div>
          <button type="submit" className={buttonClass} disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
      <section aria-labelledby="fixed-h" className="grid max-w-xl gap-2">
        <h2 id="fixed-h" className="text-lg font-semibold">
          Limits that are fixed
        </h2>
        <p className="text-muted">
          These keep a conversation with a model from running away, and no setting raises them.
        </p>
        <ul className="list-disc pl-5">
          <li>The agent replies at most 6 times in a conversation, then hands it to a person.</li>
          <li>A pull request gets at most 40 agent turns for each version of it.</li>
          <li>One person can have the agent answer at most 10 replies an hour.</li>
          <li>Jury Forge makes at most one change a second to GitHub for an installation.</li>
          <li>A review posts at most 50 inline comments; the rest are listed in its summary.</li>
        </ul>
      </section>
    </div>
  );
}
