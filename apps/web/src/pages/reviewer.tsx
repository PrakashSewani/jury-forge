// Reviewer (v1-ui): the built-in reviewer's model, chosen from a provider's catalog, and its instructions. A change is a
// new version; the old one is kept. "Try on a PR" runs the real reviewer on a pull request and shows what it would say,
// and posts nothing. Everything a model wrote is shown as text.

import { Link } from '@tanstack/react-router';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiError } from '../api.ts';
import { Field, inputClass } from '../forms.tsx';
import { formatWhen } from '../providers-model.ts';
import {
  useModelBinding,
  useReviewer,
  useRunCheck,
  useSaveReviewer,
  useStartTry,
  useTryResult,
} from '../reviewer-api.ts';
import {
  groupModels,
  modelLabel,
  notReadyWords,
  type ReviewerResponse,
  readiness,
  tryFinished,
  validateTry,
} from '../reviewer-model.ts';
import { SEVERITY_WORDS, stopWords } from '../sessions-model.ts';
import { buttonClass, Empty, ErrorState, Loading, PageHeading, quietButtonClass } from '../ui.tsx';

function Check({ providerId, modelId }: { providerId: string; modelId: string }) {
  const binding = useModelBinding(providerId, modelId);
  const run = useRunCheck(providerId, modelId);
  const ready = readiness(binding.data ?? null);
  return (
    <section className="grid gap-2 rounded-md border border-line p-3" aria-label="Capability check">
      <p role="status" data-testid="readiness">
        {binding.isPending ? 'Looking up the capability check…' : ready.words}
      </p>
      {ready.state === 'needs_check' || ready.state === 'checking' ? (
        <div className="grid gap-2">
          <p className="text-sm text-muted">
            The check sends a few short test prompts to the provider to learn how the model takes
            instructions and returns structured answers. No code from your repositories is sent.
          </p>
          <div>
            <button
              type="button"
              className={quietButtonClass}
              disabled={run.isPending || ready.state === 'checking'}
              onClick={() => run.mutate()}
            >
              {ready.state === 'checking' ? 'Checking…' : 'Run the check'}
            </button>
          </div>
        </div>
      ) : null}
      {run.error instanceof ApiError ? <ErrorState error={run.error} /> : null}
    </section>
  );
}

function Model({ data }: { data: ReviewerResponse }) {
  const save = useSaveReviewer();
  const current = data.reviewer?.version ?? null;
  const [modelId, setModelId] = useState(current?.model?.provider_model_id ?? '');
  const [instructions, setInstructions] = useState(current?.instructions ?? '');
  const [shown, setShown] = useState(false);
  // A saved version is what the form starts from, and follows it after a save.
  useEffect(() => {
    setModelId(current?.model?.provider_model_id ?? '');
    setInstructions(current?.instructions ?? '');
  }, [current?.model?.provider_model_id, current?.instructions]);
  const groups = groupModels(data.models);
  const chosen = data.models.find((m) => m.provider_model_id === modelId) ?? null;
  const tooLong = instructions.trim().length > data.limits.max_instructions;
  const dirty =
    modelId !== (current?.model?.provider_model_id ?? '') ||
    instructions.trim() !== (current?.instructions ?? '');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (modelId === '' || tooLong) return;
    save.mutate({ provider_model_id: modelId, instructions: instructions.trim() });
  };
  return (
    <form
      onSubmit={submit}
      noValidate
      className="grid gap-4 rounded-lg border border-line bg-surface p-4"
      aria-label="Reviewer settings"
    >
      <Field
        label="Model"
        hint="Only models a provider lists can be chosen."
        error={shown && modelId === '' ? 'Choose a model.' : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <select
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            className={inputClass}
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
          >
            <option value="">Choose a model…</option>
            {groups.map((g) => (
              <optgroup key={g.provider} label={g.provider}>
                {g.models.map((m) => (
                  <option key={m.provider_model_id} value={m.provider_model_id}>
                    {modelLabel(m)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}
      </Field>
      <Field
        label="Instructions (optional)"
        hint={`Added to the reviewer’s prompt, after its fixed rules. They cannot loosen those rules. ${instructions.trim().length} of ${data.limits.max_instructions} characters.`}
        error={tooLong ? `Keep it under ${data.limits.max_instructions} characters.` : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <textarea
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            className={`${inputClass} min-h-32 py-2`}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            spellCheck
          />
        )}
      </Field>
      {save.error instanceof ApiError ? <ErrorState error={save.error} /> : null}
      {save.isSuccess && !dirty ? (
        <p role="status">{save.data.changed ? 'Saved as a new version.' : 'Nothing changed.'}</p>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <button
          type="submit"
          className={buttonClass}
          disabled={save.isPending || (!dirty && current !== null)}
        >
          {save.isPending
            ? 'Saving…'
            : current === null
              ? 'Set up the reviewer'
              : 'Save as a new version'}
        </button>
      </div>
      {chosen === null || chosen.provider_model_id !== current?.model?.provider_model_id ? null : (
        <Check providerId={chosen.provider_id} modelId={chosen.model_id} />
      )}
    </form>
  );
}

function Try() {
  const start = useStartTry();
  const [repo, setRepo] = useState('');
  const [pr, setPr] = useState('');
  const [shown, setShown] = useState(false);
  const [turnId, setTurnId] = useState<string | null>(null);
  const result = useTryResult(turnId);
  const errors = shown ? validateTry(repo, pr) : {};
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (Object.keys(validateTry(repo, pr)).length > 0) return;
    setTurnId(null);
    start.mutate(
      { repo: repo.trim(), pr: Number(pr.trim()) },
      { onSuccess: (r) => setTurnId(r.turn_id) },
    );
  };
  const r = result.data;
  const notReady =
    start.error instanceof ApiError && start.error.problem.code === 'reviewer_not_ready'
      ? start.error
      : null;
  return (
    <section aria-labelledby="try-h" className="grid gap-4">
      <h2 id="try-h" className="text-lg font-semibold">
        Try on a pull request
      </h2>
      <p className="text-muted">
        Runs the reviewer on a pull request of an installed repository and shows what it would say.{' '}
        <strong>Nothing is posted</strong> to GitHub and no finding is kept.
      </p>
      <form
        onSubmit={submit}
        noValidate
        className="flex flex-wrap items-end gap-3"
        aria-label="Try on a pull request"
      >
        <Field label="Repository" error={errors.repo}>
          {({ id, describedBy, invalid }) => (
            <input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              className={inputClass}
              placeholder="owner/name"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <Field label="Pull request number" error={errors.pr}>
          {({ id, describedBy, invalid }) => (
            <input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              className={`${inputClass} w-32`}
              inputMode="numeric"
              value={pr}
              onChange={(e) => setPr(e.target.value)}
              autoComplete="off"
            />
          )}
        </Field>
        <button
          type="submit"
          className={buttonClass}
          disabled={
            start.isPending || (turnId !== null && r !== undefined && !tryFinished(r.status))
          }
        >
          Try it
        </button>
      </form>
      {notReady === null ? null : (
        <p role="alert" className="rounded-md border border-line p-3">
          {notReadyWords(
            String(notReady.problem.extra?.['fallback'] ?? ''),
            (notReady.problem.extra?.['reviewers'] as
              | { slug: string; decision: string; reason: string | null }[]
              | undefined) ?? [],
          )}
        </p>
      )}
      {start.error instanceof ApiError && notReady === null ? (
        <ErrorState error={start.error} />
      ) : null}
      {turnId !== null && result.isPending ? <Loading label="Starting" /> : null}
      {result.error instanceof ApiError ? <ErrorState error={result.error} /> : null}
      {r === undefined ? null : (
        <div
          className="grid gap-3 rounded-lg border border-line bg-surface p-4"
          data-testid="try-result"
        >
          <h3 className="font-semibold">
            {r.repo} #{r.pr_number}
          </h3>
          {tryFinished(r.status) ? null : (
            <Loading label="The reviewer is reading the pull request" />
          )}
          {r.status === 'completed' ? (
            <>
              <p data-testid="try-summary">{r.summary ?? 'The reviewer gave no summary.'}</p>
              {r.coverage_line === null ? null : (
                <p className="text-sm text-muted">{r.coverage_line}</p>
              )}
              <p className="font-medium">
                {r.findings.length === 0
                  ? r.clean_wording === 'no_issues_found'
                    ? 'It found no issues.'
                    : 'It found no issues in what it reviewed.'
                  : `It would post ${r.findings.length} ${r.findings.length === 1 ? 'finding' : 'findings'}.`}
                {r.suppressed.length > 0
                  ? ` ${r.suppressed.length} held back because they were already dismissed here.`
                  : ''}
              </p>
              <ul className="grid gap-3" aria-label="What it would post">
                {r.findings.map((f) => (
                  <li
                    key={`${f.path}:${f.line}:${f.title}`}
                    className="grid gap-1 rounded-md border border-line p-3"
                  >
                    <p className="font-semibold">
                      <span className="mr-2 rounded border border-line px-1.5 text-sm">
                        {SEVERITY_WORDS[f.severity] ?? f.severity}
                      </span>
                      {f.title}
                    </p>
                    <p className="text-sm text-muted">
                      <code>
                        {f.path}:{f.line}
                      </code>{' '}
                      · confidence {Math.round(f.confidence * 100)}%
                    </p>
                    <p className="whitespace-pre-wrap">{f.body}</p>
                    <pre className="overflow-x-auto rounded-md bg-surface-2 p-2 text-sm">
                      {f.evidence}
                    </pre>
                  </li>
                ))}
              </ul>
              <p className="text-sm text-muted">
                Nothing was posted.{' '}
                <Link
                  to="/sessions/$id"
                  params={{ id: r.session_id }}
                  className="text-accent underline"
                >
                  See this pull request’s session
                </Link>
                .
              </p>
            </>
          ) : tryFinished(r.status) ? (
            <p role="alert">
              The dry run did not finish.{' '}
              {stopWords(r.stop_reason) ?? 'It stopped before it could say anything.'} Nothing was
              posted.
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function Reviewer() {
  const reviewer = useReviewer();
  if (reviewer.isPending) return <Loading label="Loading the reviewer" />;
  if (reviewer.error instanceof ApiError)
    return <ErrorState error={reviewer.error} onRetry={() => void reviewer.refetch()} />;
  const data = reviewer.data;
  if (data === undefined) return null;
  const v = data.reviewer?.version ?? null;
  return (
    <div className="grid gap-6">
      <PageHeading>Reviewer</PageHeading>
      <p className="text-muted">
        Jury Forge’s reviewer reads each pull request you ask about and raises problems it can show
        in the code. It runs on a model from one of your providers.
      </p>
      {data.models.length === 0 ? (
        <Empty title="No model to choose yet">
          A model comes from a provider’s catalog.{' '}
          <Link to="/providers" className="text-accent underline">
            Add and verify a provider
          </Link>{' '}
          first.
        </Empty>
      ) : (
        <Model data={data} />
      )}
      {v === null ? null : (
        <p className="text-sm text-muted" data-testid="version">
          Version {v.number} of {data.reviewer?.versions}
          {v.created_by === null ? '' : `, saved by ${v.created_by}`}
          {v.created_at === null ? '' : ` ${formatWhen(v.created_at, new Date())}`}. Earlier
          versions are kept, so every past review names the version that ran.
        </p>
      )}
      {v === null ? null : <Try />}
    </div>
  );
}
