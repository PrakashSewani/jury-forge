// Sessions (v1-ui): the inbox of reviewed pull requests, with filters, and a link to GitHub for each.

import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ApiError } from '../api.ts';
import { Field, inputClass } from '../forms.tsx';
import { formatWhen } from '../providers-model.ts';
import { type SessionFilters, useSessionList } from '../sessions-api.ts';
import { phaseOf, phaseWords, SESSION_STATES, stateWords } from '../sessions-model.ts';
import { buttonClass, Empty, ErrorState, Loading, PageHeading, quietButtonClass } from '../ui.tsx';

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export function Sessions() {
  const [filters, setFilters] = useState<SessionFilters>({ state: '', repo: '' });
  const [draft, setDraft] = useState<SessionFilters>(filters);
  const [repoError, setRepoError] = useState<string | undefined>();
  const list = useSessionList(filters);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const repo = draft.repo.trim();
    if (repo !== '' && !REPO.test(repo)) {
      setRepoError('Write it as owner/name, for example acme/orders.');
      return;
    }
    setRepoError(undefined);
    setFilters({ state: draft.state, repo });
  };
  const sessions = list.data?.pages.flatMap((p) => p.sessions) ?? [];
  const filtered = filters.state !== '' || filters.repo !== '';
  const now = new Date();
  return (
    <div className="grid gap-6">
      <PageHeading>Sessions</PageHeading>
      <p className="text-muted">
        Each pull request Jury Forge has been asked about is one session, with its reviews and
        conversation.
      </p>
      <form
        onSubmit={apply}
        noValidate
        className="flex flex-wrap items-end gap-3"
        aria-label="Filter sessions"
      >
        <Field label="State">
          {({ id, describedBy }) => (
            <select
              id={id}
              aria-describedby={describedBy}
              className={inputClass}
              value={draft.state}
              onChange={(e) => setDraft({ ...draft, state: e.target.value })}
            >
              <option value="">Any</option>
              {SESSION_STATES.map((s) => (
                <option key={s} value={s}>
                  {stateWords(s)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Repository" error={repoError}>
          {({ id, describedBy, invalid }) => (
            <input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              className={inputClass}
              placeholder="owner/name"
              value={draft.repo}
              onChange={(e) => setDraft({ ...draft, repo: e.target.value })}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <button type="submit" className={buttonClass}>
          Filter
        </button>
      </form>
      {list.isPending ? <Loading label="Loading sessions" /> : null}
      {list.error instanceof ApiError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : null}
      {list.data !== undefined && sessions.length === 0 ? (
        <Empty title={filtered ? 'No session matches' : 'No session yet'}>
          {filtered
            ? 'Try another state or repository, or clear the filters.'
            : 'Add the review label to a pull request, or use the Review action on its Check Run, and its session appears here.'}
        </Empty>
      ) : null}
      {sessions.length === 0 ? null : (
        <ul className="grid gap-3" aria-label="Sessions">
          {sessions.map((s) => (
            <li
              key={s.id}
              className="grid gap-1 rounded-lg border border-line bg-surface p-4"
              data-testid="session"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-lg font-semibold">
                  <Link to="/sessions/$id" params={{ id: s.id }} className="text-accent underline">
                    {s.repo} #{s.pr_number}
                  </Link>
                </h2>
                <a className="text-sm text-accent underline" href={s.pr_url} rel="noreferrer">
                  View on GitHub
                </a>
              </div>
              <p className="text-sm text-muted">
                {stateWords(s.state)} ·{' '}
                {s.latest_turn === null
                  ? 'no review yet'
                  : phaseWords(phaseOf(s.latest_turn.status))}{' '}
                · {formatWhen(s.activity_at, now)}
              </p>
              <p className="text-sm">
                {s.findings.total === 0
                  ? 'No findings.'
                  : `${s.findings.standing} of ${s.findings.total} ${s.findings.total === 1 ? 'finding' : 'findings'} still stand${s.findings.critical > 0 ? `, ${s.findings.critical} critical` : ''}.`}
              </p>
              {s.needs_human_reason === null ? null : (
                <p className="text-sm text-danger">A person is needed here.</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {list.hasNextPage ? (
        <div>
          <button
            type="button"
            className={quietButtonClass}
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Show more'}
          </button>
        </div>
      ) : null}
    </div>
  );
}
