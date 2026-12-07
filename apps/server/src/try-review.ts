// "Try on a PR" (WP 1-43; v1-ui "Reviewers"): the owner runs the real pipeline, with the real reviewer, on a pull request
// of an installed repository and reads what it would say, **without anything being posted**. It is a turn of intent `try`
// (turn-job.ts runs every step but publish), routed exactly as a real request is, so a model that cannot run says so here
// first. It leaves no finding, no Check Run, no comment, and no mark on the session, and never closes another turn.

import { type ForgeAdapter, ForgeError } from '@jury-forge/contracts';
import type { Fallback, RouteEntry, WebhookIntent } from '@jury-forge/domain';
import type { Store } from '@jury-forge/store';
import { type AdmitDeps, admitReview } from './admit-review.ts';

export type TryStart =
  | { outcome: 'started'; turnId: string; sessionId: string }
  | { outcome: 'no_app' }
  | { outcome: 'repository_unknown' }
  | { outcome: 'pull_not_found' }
  | { outcome: 'not_ready'; fallback: Fallback; entries: RouteEntry[] };

export interface TryDeps extends Pick<AdmitDeps, 'enqueue' | 'current' | 'now'> {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
}

export async function startTry(
  deps: TryDeps,
  orgId: string,
  input: { repo: string; prNumber: number; actor: { login: string; githubId: number } },
): Promise<TryStart> {
  const forge = await deps.forgeFor(orgId);
  if (forge === null) return { outcome: 'no_app' };
  const row = await deps.store
    .forOrg(orgId)
    .selectFrom('repositories')
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'repositories.installation_id')
        .onRef('installations.org_id', '=', 'repositories.org_id'),
    )
    .select([
      'repositories.external_id as repository_external_id',
      'repositories.full_name as full_name',
      'repositories.private as private',
      'repositories.default_branch as default_branch',
      'installations.external_id as installation_external_id',
    ])
    .where('installations.status', '=', 'active')
    .where('repositories.full_name', '=', input.repo)
    .executeTakeFirst();
  if (row === undefined) return { outcome: 'repository_unknown' };
  const [owner = '', name = ''] = row.full_name.split('/');
  const installationId = Number(row.installation_external_id);
  let pull: Awaited<ReturnType<ForgeAdapter['getPullRequest']>>;
  try {
    pull = await forge.getPullRequest({
      repo: { installationId, owner, name },
      number: input.prNumber,
    });
  } catch (error) {
    if (error instanceof ForgeError && error.code === 'not_found')
      return { outcome: 'pull_not_found' };
    throw error;
  }
  const intent: Extract<WebhookIntent, { kind: 'review_requested' }> = {
    kind: 'review_requested',
    via: 'check_run',
    headSha: pull.headSha,
    installationId,
    repo: {
      externalId: Number(row.repository_external_id),
      fullName: row.full_name,
      private: row.private,
      defaultBranch: row.default_branch,
    },
    prNumber: input.prNumber,
    sender: { login: input.actor.login, type: 'User', id: input.actor.githubId },
    prAuthor: pull.author.login,
    fromFork: pull.fromFork,
  };
  const admitted = await admitReview(deps, orgId, {
    intent,
    untrusted: pull.fromFork,
    purpose: 'try',
  });
  switch (admitted.outcome) {
    case 'turn':
      return { outcome: 'started', turnId: admitted.turnId, sessionId: admitted.sessionId };
    case 'fallback':
      return { outcome: 'not_ready', fallback: admitted.fallback, entries: admitted.entries };
    case 'unknown_repository':
      return { outcome: 'repository_unknown' };
  }
}

export interface TryResult {
  turnId: string;
  sessionId: string;
  status: string;
  stopReason: string | null;
  repo: string;
  prNumber: number;
  headSha: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  tokens: number;
  summary: string | null;
  coverageLine: string | null;
  cleanWording: string | null;
  findings: {
    path: string;
    line: number;
    severity: string;
    category: string;
    title: string;
    body: string;
    evidence: string;
    confidence: number;
    suggestion: { description: string; patch: string } | null;
  }[];
  suppressed: { path: string; line: number; title: string; reason: string }[];
  counts: {
    proposed: number;
    grounded: number;
    suppressed: number;
    dropped: number;
    merged: number;
  } | null;
}

/** What a dry run found, from its own steps; null for a turn that is not one of the owner's dry runs. */
export async function readTry(
  store: Store,
  orgId: string,
  turnId: string,
): Promise<TryResult | null> {
  const scope = store.forOrg(orgId);
  const turn = await scope
    .selectFrom('session_turns')
    .innerJoin('pr_sessions', (join) =>
      join
        .onRef('pr_sessions.id', '=', 'session_turns.session_id')
        .onRef('pr_sessions.org_id', '=', 'session_turns.org_id'),
    )
    .innerJoin('repositories', (join) =>
      join
        .onRef('repositories.id', '=', 'pr_sessions.repository_id')
        .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
    )
    .select([
      'session_turns.id as id',
      'session_turns.session_id as session_id',
      'session_turns.status as status',
      'session_turns.stop_reason as stop_reason',
      'session_turns.created_at as created_at',
      'session_turns.finished_at as finished_at',
      'session_turns.tokens as tokens',
      'session_turns.config_snapshot as snapshot',
      'pr_sessions.pr_number as pr_number',
      'repositories.full_name as full_name',
    ])
    .where('session_turns.id', '=', turnId)
    .where('session_turns.intent', '=', 'try')
    .executeTakeFirst();
  if (turn === undefined) return null;
  const steps = await scope
    .selectFrom('turn_steps')
    .select(['step', 'output'])
    .where('turn_id', '=', turnId)
    .execute();
  const out = (name: string) =>
    (steps.find((s) => s.step === name)?.output ?? null) as Record<string, unknown> | null;
  const ground = out('ground') as {
    grounded?: TryResult['findings'][number][];
    suppressed?: TryResult['suppressed'];
    counts?: TryResult['counts'];
  } | null;
  const juror = out('juror') as { summary?: string } | null;
  const plan = out('plan') as { coverage_line?: string; clean_wording?: string } | null;
  return {
    turnId: turn.id,
    sessionId: turn.session_id,
    status: turn.status,
    stopReason: turn.stop_reason,
    repo: turn.full_name,
    prNumber: turn.pr_number,
    headSha: (turn.snapshot as { head_sha?: string | null } | null)?.head_sha ?? null,
    createdAt: turn.created_at as Date,
    finishedAt: turn.finished_at as Date | null,
    tokens: Number(turn.tokens),
    summary: juror?.summary ?? null,
    coverageLine: plan?.coverage_line ?? null,
    cleanWording: plan?.clean_wording ?? null,
    findings: (ground?.grounded ?? []).map((f) => ({
      path: f.path,
      line: f.line,
      severity: f.severity,
      category: f.category,
      title: f.title,
      body: f.body,
      evidence: f.evidence,
      confidence: f.confidence,
      suggestion: f.suggestion ?? null,
    })),
    suppressed: ground?.suppressed ?? [],
    counts: ground?.counts ?? null,
  };
}
