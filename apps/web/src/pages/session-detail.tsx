// One session (v1-ui, the core screen): the header, the progress strip, the findings with their one-click verdicts, the
// timeline of reviews and replies, what was and was not reviewed, and the cost. Everything a model or a person wrote is
// shown as text; nothing here renders it as markup. The conversation lives on GitHub: this page links there.

import { Link } from '@tanstack/react-router';
import { ApiError } from '../api.ts';
import { formatTokens, formatWhen } from '../providers-model.ts';
import { useSessionDetail, useVerdict } from '../sessions-api.ts';
import {
  buildTimeline,
  coverageSummary,
  coverageWords,
  type FindingJson,
  findingStatusWords,
  formatCost,
  formatDuration,
  myVerdict,
  phaseOf,
  phaseWords,
  SEVERITY_WORDS,
  stateWords,
  stopWords,
  type TurnJson,
  triggerWords,
  turnDuration,
  VERDICTS,
} from '../sessions-model.ts';
import { Empty, ErrorState, Loading, PageHeading, quietButtonClass } from '../ui.tsx';

function Verdicts({
  sessionId,
  finding,
  login,
}: {
  sessionId: string;
  finding: FindingJson;
  login: string;
}) {
  const verdict = useVerdict(sessionId);
  const mine = myVerdict(finding, login);
  const others = finding.feedback.filter(
    (f) => f.login === null || f.login.toLowerCase() !== login.toLowerCase(),
  );
  return (
    <div className="grid gap-2">
      <fieldset className="flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">{`Your verdict on ${finding.title ?? 'this finding'}`}</legend>
        {VERDICTS.map((v) => (
          <button
            key={v.value}
            type="button"
            aria-pressed={mine === v.value}
            disabled={verdict.isPending}
            onClick={() => verdict.mutate({ findingId: finding.id, verdict: v.value })}
            className={`${quietButtonClass} aria-pressed:border-accent aria-pressed:font-semibold`}
          >
            {v.label}
          </button>
        ))}
      </fieldset>
      {verdict.error instanceof ApiError ? <ErrorState error={verdict.error} /> : null}
      {others.length === 0 ? null : (
        <p className="text-sm text-muted">
          {others.map((f) => `Marked ${f.verdict} by ${f.login ?? 'someone'}`).join('; ')}.
        </p>
      )}
    </div>
  );
}

function Finding({
  sessionId,
  finding,
  login,
}: {
  sessionId: string;
  finding: FindingJson;
  login: string;
}) {
  return (
    <li className="grid gap-2 rounded-lg border border-line p-4" data-testid="finding">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold">
          <span className="mr-2 rounded border border-line px-1.5 text-sm">
            {SEVERITY_WORDS[finding.severity] ?? finding.severity}
          </span>
          {finding.title ?? 'Finding'}
        </h4>
        <span className="text-sm text-muted">{findingStatusWords(finding.status)}</span>
      </div>
      <p className="text-sm text-muted">
        {finding.comment_url === null ? (
          <code>
            {finding.file}
            {finding.line === null ? '' : `:${finding.line}`}
          </code>
        ) : (
          <a className="text-accent underline" href={finding.comment_url} rel="noreferrer">
            <code>
              {finding.file}
              {finding.line === null ? '' : `:${finding.line}`}
            </code>{' '}
            on GitHub
          </a>
        )}
        {finding.reviewer === null ? '' : ` · ${finding.reviewer}`}
        {finding.confidence === null
          ? ''
          : ` · confidence ${Math.round(finding.confidence * 100)}%`}
      </p>
      {finding.body === null ? null : <p className="whitespace-pre-wrap">{finding.body}</p>}
      {finding.evidence === null ? null : (
        <details>
          <summary className="min-h-11 cursor-pointer py-2">Evidence from the diff</summary>
          <pre className="overflow-x-auto rounded-md bg-surface-2 p-3 text-sm">
            {finding.evidence}
          </pre>
        </details>
      )}
      <Verdicts sessionId={sessionId} finding={finding} login={login} />
    </li>
  );
}

function TurnCard({
  sessionId,
  turn,
  findings,
  login,
}: {
  sessionId: string;
  turn: TurnJson;
  findings: FindingJson[];
  login: string;
}) {
  const phase = phaseOf(turn.status);
  const coverage = coverageSummary(turn.coverage);
  const why = stopWords(turn.stop_reason);
  const now = new Date();
  return (
    <li className="grid gap-3 rounded-lg border border-line bg-surface p-4" data-testid="turn">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">
          {triggerWords(turn.trigger, turn.intent)}
          {turn.actor_login === null ? '' : ` by ${turn.actor_login}`}
        </h3>
        <span className="text-sm text-muted">{formatWhen(turn.created_at, now)}</span>
      </div>
      <p role="status" aria-label="Progress" className="font-medium" data-testid="phase">
        {phaseWords(phase)}
        {turn.status === 'completed' || turn.status === 'failed'
          ? ` in ${formatDuration(turnDuration(turn))}`
          : ''}
      </p>
      {why === null ? null : <p>{why}</p>}
      {turn.route.length === 0 ? null : (
        <ul className="text-sm" aria-label="Reviewers">
          {turn.route.map((r) => (
            <li key={r.slug}>
              {r.slug}:{' '}
              {r.decision === 'run'
                ? 'ran'
                : `skipped${r.reason === null ? '' : ` (${r.reason.replaceAll('_', ' ')})`}`}
            </li>
          ))}
        </ul>
      )}
      {turn.steps.length === 0 ? null : (
        <p className="text-sm text-muted">
          Steps: {turn.steps.map((s) => `${s.step} ${formatDuration(s.ms)}`).join(' · ')}
        </p>
      )}
      {coverage === null ? null : (
        <div className="text-sm">
          <p>
            {coverage.reviewed} {coverage.reviewed === 1 ? 'file' : 'files'} reviewed
            {coverage.notReviewed.length === 0
              ? '.'
              : `, ${coverage.notReviewed.length} not fully reviewed:`}
          </p>
          {coverage.notReviewed.length === 0 ? null : (
            <ul className="list-disc pl-5" aria-label="Files not fully reviewed">
              {coverage.notReviewed.map((f) => (
                <li key={f.path}>
                  <code>{f.path}</code>: {coverageWords(f.state)}
                  {f.reason === null ? '' : ` (${f.reason.replaceAll('_', ' ')})`}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="text-sm text-muted" data-testid="cost">
        {formatTokens(turn.tokens)} tokens · {formatCost(turn.cost_micros, turn.tokens)}
      </p>
      {findings.length === 0 ? (
        turn.intent === 'reply' ? null : (
          <p className="text-sm">No findings from this review.</p>
        )
      ) : (
        <ul className="grid gap-3" aria-label="Findings">
          {findings.map((f) => (
            <Finding key={f.id} sessionId={sessionId} finding={f} login={login} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function SessionDetail({ id, login }: { id: string; login: string }) {
  const detail = useSessionDetail(id);
  if (detail.isPending) return <Loading label="Loading the session" />;
  if (detail.error instanceof ApiError) {
    return (
      <div className="grid gap-4">
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        <p>
          <Link to="/sessions" className="text-accent underline">
            ← All sessions
          </Link>
        </p>
      </div>
    );
  }
  const d = detail.data;
  if (d === undefined) return null;
  const now = new Date();
  const timeline = buildTimeline(d);
  return (
    <div className="grid gap-6">
      <p>
        <Link to="/sessions" className="text-accent underline">
          ← All sessions
        </Link>
      </p>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <PageHeading>
          {d.session.repo} #{d.session.pr_number}
        </PageHeading>
        <a className="text-accent underline" href={d.session.pr_url} rel="noreferrer">
          View on GitHub
        </a>
      </div>
      <p className="text-muted">
        {stateWords(d.session.state)} · generation {d.session.generation}
        {d.session.head_sha === null ? '' : ` · head ${d.session.head_sha.slice(0, 7)}`} · last
        activity {formatWhen(d.session.last_turn_at ?? d.session.created_at, now)}
      </p>
      {d.session.needs_human_reason === null ? null : (
        <p role="note" className="rounded-md border border-line p-3">
          A person is needed on this pull request.
        </p>
      )}
      {timeline.length === 0 ? (
        <Empty title="Nothing has happened here yet">
          A review appears here once one is requested.
        </Empty>
      ) : (
        <ol className="grid gap-4" aria-label="Timeline">
          {timeline.map((event) =>
            event.kind === 'turn' ? (
              <TurnCard
                key={`t-${event.turn.id}`}
                sessionId={d.session.id}
                turn={event.turn}
                findings={event.findings}
                login={login}
              />
            ) : (
              <li
                key={`m-${event.message.id}`}
                className="grid gap-1 rounded-lg border border-line p-4"
                data-testid="message"
              >
                <p className="text-sm text-muted">
                  {event.message.role === 'agent'
                    ? 'Jury Forge'
                    : (event.message.author ?? 'Someone')}{' '}
                  wrote · {formatWhen(event.message.created_at, now)}
                  {event.message.versions > 1
                    ? ` · edited (${event.message.versions} versions)`
                    : ''}
                  {event.message.comment_url === null ? null : (
                    <>
                      {' · '}
                      <a
                        className="text-accent underline"
                        href={event.message.comment_url}
                        rel="noreferrer"
                      >
                        on GitHub
                      </a>
                    </>
                  )}
                </p>
                <p className="whitespace-pre-wrap">{event.message.body ?? ''}</p>
              </li>
            ),
          )}
        </ol>
      )}
    </div>
  );
}
