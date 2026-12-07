// Reading sessions for the owner's screens (WP 1-42; v1-ui: the inbox and the session detail). Read-only, one tenant,
// bounded: a list is a page and a detail holds at most the newest turns, findings, and messages. Nothing here writes.

import { sql } from 'kysely';
import type { Store } from './store.ts';

export const MAX_SESSION_PAGE = 100;
export const DETAIL_LIMITS = { turns: 100, findings: 500, messages: 300 } as const;

export interface SessionListQuery {
  /** A session state, or any. */
  state?: string | undefined;
  /** `owner/name`, exactly, or any. */
  repo?: string | undefined;
  limit?: number | undefined;
  /** Where the last page ended. */
  after?: { activityAt: Date; id: string } | undefined;
}

export interface SessionListItem {
  id: string;
  repo: string;
  prNumber: number;
  baseUrl: string;
  state: string;
  generation: number;
  needsHumanReason: string | null;
  createdAt: Date;
  /** The last turn, or when the session began: what the list is ordered by. */
  activityAt: Date;
  latestTurn: {
    id: string;
    status: string;
    stopReason: string | null;
    trigger: string;
    intent: string | null;
  } | null;
  findings: { total: number; standing: number; critical: number };
}

export async function listSessions(
  store: Store,
  orgId: string,
  query: SessionListQuery = {},
): Promise<{ sessions: SessionListItem[]; next: { activityAt: Date; id: string } | null }> {
  const limit = Math.min(Math.max(1, query.limit ?? 50), MAX_SESSION_PAGE);
  const scope = store.forOrg(orgId);
  let select = scope
    .selectFrom('pr_sessions')
    .innerJoin('repositories', (join) =>
      join
        .onRef('repositories.id', '=', 'pr_sessions.repository_id')
        .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
    )
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'pr_sessions.installation_id')
        .onRef('installations.org_id', '=', 'pr_sessions.org_id'),
    )
    .select([
      'pr_sessions.id as id',
      'pr_sessions.pr_number as pr_number',
      'pr_sessions.state as state',
      'pr_sessions.generation as generation',
      'pr_sessions.needs_human_reason as needs_human_reason',
      'pr_sessions.created_at as created_at',
      'pr_sessions.last_turn_at as last_turn_at',
      'repositories.full_name as full_name',
      'installations.base_url as base_url',
      sql<Date>`coalesce(pr_sessions.last_turn_at, pr_sessions.created_at)`.as('activity_at'),
    ]);
  if (query.state !== undefined) select = select.where('pr_sessions.state', '=', query.state);
  if (query.repo !== undefined) select = select.where('repositories.full_name', '=', query.repo);
  if (query.after !== undefined) {
    const { activityAt, id } = query.after;
    select = select.where(
      sql<boolean>`(coalesce(pr_sessions.last_turn_at, pr_sessions.created_at), pr_sessions.id) < (${activityAt}, ${id}::uuid)`,
    );
  }
  const rows = await select
    .orderBy(sql`coalesce(pr_sessions.last_turn_at, pr_sessions.created_at)`, 'desc')
    .orderBy('pr_sessions.id', 'desc')
    .limit(limit + 1)
    .execute();
  const page = rows.slice(0, limit);
  const ids = page.map((r) => r.id);

  const counts = new Map<string, { total: number; standing: number; critical: number }>();
  const latest = new Map<string, SessionListItem['latestTurn']>();
  if (ids.length > 0) {
    const findings = await scope
      .selectFrom('session_findings')
      .select(['session_id', 'status', 'severity', (eb) => eb.fn.countAll<string>().as('n')])
      .where('session_id', 'in', ids)
      .groupBy(['session_id', 'status', 'severity'])
      .execute();
    for (const f of findings) {
      const c = counts.get(f.session_id) ?? { total: 0, standing: 0, critical: 0 };
      const n = Number(f.n);
      c.total += n;
      if (STANDING.has(f.status)) {
        c.standing += n;
        if (f.severity === 'critical') c.critical += n;
      }
      counts.set(f.session_id, c);
    }
    const turns = await scope
      .selectFrom('session_turns')
      .select(['id', 'session_id', 'status', 'stop_reason', 'trigger', 'intent', 'created_at'])
      .where('session_id', 'in', ids)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    for (const t of turns) {
      if (latest.has(t.session_id)) continue;
      latest.set(t.session_id, {
        id: t.id,
        status: t.status,
        stopReason: t.stop_reason,
        trigger: t.trigger,
        intent: t.intent,
      });
    }
  }
  const sessions = page.map(
    (r): SessionListItem => ({
      id: r.id,
      repo: r.full_name,
      prNumber: r.pr_number,
      baseUrl: r.base_url,
      state: r.state,
      generation: r.generation,
      needsHumanReason: r.needs_human_reason,
      createdAt: r.created_at as Date,
      activityAt: new Date(r.activity_at as unknown as string),
      latestTurn: latest.get(r.id) ?? null,
      findings: counts.get(r.id) ?? { total: 0, standing: 0, critical: 0 },
    }),
  );
  const last = sessions.at(-1);
  return {
    sessions,
    next:
      rows.length > limit && last !== undefined
        ? { activityAt: last.activityAt, id: last.id }
        : null,
  };
}

/** The statuses of a finding that still stands, for the counts a person scans. */
const STANDING = new Set(['open', 'fix_candidate', 'addressed', 'reopened']);

export interface SessionDetail {
  session: {
    id: string;
    repo: string;
    prNumber: number;
    baseUrl: string;
    state: string;
    generation: number;
    headSha: string | null;
    needsHumanReason: string | null;
    createdAt: Date;
    lastTurnAt: Date | null;
  };
  turns: {
    id: string;
    generation: number;
    trigger: string;
    intent: string | null;
    actorLogin: string | null;
    status: string;
    stopReason: string | null;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    tokens: number;
    costMicros: number;
    /** The reviewers the router chose or skipped, and why (the turn's snapshot). */
    route: { slug: string; decision: string; reason: string | null }[];
    steps: { step: string; ms: number; tokens: number }[];
    /** The coverage manifest: what was reviewed and what was not. */
    coverage: { path: string; state: string; reason: string | null }[] | null;
  }[];
  findings: {
    id: string;
    turnId: string;
    reviewer: string | null;
    severity: string;
    category: string;
    file: string;
    line: number | null;
    status: string;
    confidence: number | null;
    title: string | null;
    body: string | null;
    evidence: string | null;
    commentId: number | null;
    createdAt: Date;
    feedback: {
      id: string;
      verdict: string;
      reason: string | null;
      login: string | null;
      createdAt: Date;
    }[];
  }[];
  messages: {
    id: string;
    threadId: string | null;
    role: string;
    author: string | null;
    commentId: number | null;
    body: string | null;
    versions: number;
    createdAt: Date;
  }[];
}

export async function readSession(
  store: Store,
  orgId: string,
  sessionId: string,
): Promise<SessionDetail | null> {
  const scope = store.forOrg(orgId);
  const head = await scope
    .selectFrom('pr_sessions')
    .innerJoin('repositories', (join) =>
      join
        .onRef('repositories.id', '=', 'pr_sessions.repository_id')
        .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
    )
    .innerJoin('installations', (join) =>
      join
        .onRef('installations.id', '=', 'pr_sessions.installation_id')
        .onRef('installations.org_id', '=', 'pr_sessions.org_id'),
    )
    .select([
      'pr_sessions.id as id',
      'pr_sessions.pr_number as pr_number',
      'pr_sessions.state as state',
      'pr_sessions.generation as generation',
      'pr_sessions.head_sha as head_sha',
      'pr_sessions.needs_human_reason as needs_human_reason',
      'pr_sessions.created_at as created_at',
      'pr_sessions.last_turn_at as last_turn_at',
      'repositories.full_name as full_name',
      'installations.base_url as base_url',
    ])
    .where('pr_sessions.id', '=', sessionId)
    .executeTakeFirst();
  if (head === undefined) return null;

  const turnRows = await scope
    .selectFrom('session_turns')
    .selectAll()
    .where('session_id', '=', sessionId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(DETAIL_LIMITS.turns)
    .execute();
  const turnIds = turnRows.map((t) => t.id);
  const steps =
    turnIds.length === 0
      ? []
      : await scope
          .selectFrom('turn_steps')
          .select(['turn_id', 'step', 'ms', 'tokens', 'created_at'])
          .where('turn_id', 'in', turnIds)
          .orderBy('created_at')
          .execute();
  const manifests =
    turnIds.length === 0
      ? []
      : await scope
          .selectFrom('coverage_manifests')
          .select(['turn_id', 'files'])
          .where('turn_id', 'in', turnIds)
          .execute();

  const findingRows = await scope
    .selectFrom('session_findings')
    .leftJoin('reviewer_versions', (join) =>
      join
        .onRef('reviewer_versions.id', '=', 'session_findings.reviewer_version_id')
        .onRef('reviewer_versions.org_id', '=', 'session_findings.org_id'),
    )
    .leftJoin('reviewers', (join) =>
      join
        .onRef('reviewers.id', '=', 'reviewer_versions.reviewer_id')
        .onRef('reviewers.org_id', '=', 'reviewer_versions.org_id'),
    )
    .select([
      'session_findings.id as id',
      'session_findings.turn_id as turn_id',
      'session_findings.severity as severity',
      'session_findings.category as category',
      'session_findings.file as file',
      'session_findings.line as line',
      'session_findings.status as status',
      'session_findings.confidence as confidence',
      'session_findings.evidence as evidence',
      'session_findings.external_id as external_id',
      'session_findings.created_at as created_at',
      'reviewers.name as reviewer',
    ])
    .where('session_findings.session_id', '=', sessionId)
    .orderBy('session_findings.created_at', 'desc')
    .orderBy('session_findings.id', 'desc')
    .limit(DETAIL_LIMITS.findings)
    .execute();
  const findingIds = findingRows.map((f) => f.id);
  const feedbackRows =
    findingIds.length === 0
      ? []
      : await scope
          .selectFrom('finding_feedback')
          .select([
            'id',
            'finding_id',
            'user_id',
            'author_login',
            'verdict',
            'reason',
            'created_at',
          ])
          .where('finding_id', 'in', findingIds)
          .orderBy('created_at', 'desc')
          .execute();
  const userIds = [
    ...new Set(feedbackRows.flatMap((f) => (f.user_id === null ? [] : [f.user_id]))),
  ];
  const logins = new Map<string, string>();
  if (userIds.length > 0) {
    for (const u of await store.instance
      .selectFrom('users')
      .select(['id', 'login'])
      .where('id', 'in', userIds)
      .execute()) {
      logins.set(u.id, u.login);
    }
  }

  const messageRows = await scope
    .selectFrom('session_messages')
    .select(['id', 'thread_id', 'role', 'author_login', 'github_comment_id', 'created_at'])
    .where('session_id', '=', sessionId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(DETAIL_LIMITS.messages)
    .execute();
  const messageIds = messageRows.map((m) => m.id);
  const versionRows =
    messageIds.length === 0
      ? []
      : await scope
          .selectFrom('message_versions')
          .select(['session_message_id', 'body', 'observed_at'])
          .where('session_message_id', 'in', messageIds)
          .orderBy('observed_at')
          .execute();
  const latestBody = new Map<string, string>();
  const versionCount = new Map<string, number>();
  for (const v of versionRows) {
    latestBody.set(v.session_message_id, v.body);
    versionCount.set(v.session_message_id, (versionCount.get(v.session_message_id) ?? 0) + 1);
  }

  const stepsOf = (turnId: string) =>
    steps
      .filter((s) => s.turn_id === turnId)
      .map((s) => ({ step: s.step, ms: s.ms, tokens: Number(s.tokens) }));
  return {
    session: {
      id: head.id,
      repo: head.full_name,
      prNumber: head.pr_number,
      baseUrl: head.base_url,
      state: head.state,
      generation: head.generation,
      headSha: head.head_sha,
      needsHumanReason: head.needs_human_reason,
      createdAt: head.created_at as Date,
      lastTurnAt: head.last_turn_at as Date | null,
    },
    turns: turnRows.map((t) => {
      const snapshot = (t.config_snapshot ?? {}) as {
        route?: { slug?: string; decision?: string; reason?: string | null }[];
      };
      const manifest = manifests.find((m) => m.turn_id === t.id);
      return {
        id: t.id,
        generation: t.generation,
        trigger: t.trigger,
        intent: t.intent,
        actorLogin: t.actor_login,
        status: t.status,
        stopReason: t.stop_reason,
        createdAt: t.created_at as Date,
        startedAt: t.started_at as Date | null,
        finishedAt: t.finished_at as Date | null,
        tokens: Number(t.tokens),
        costMicros: Number(t.cost_micros),
        route: (snapshot.route ?? []).map((r) => ({
          slug: String(r.slug ?? ''),
          decision: String(r.decision ?? ''),
          reason: r.reason ?? null,
        })),
        steps: stepsOf(t.id),
        coverage:
          manifest === undefined
            ? null
            : (manifest.files as { path: string; state: string; reason: string | null }[]).map(
                (f) => ({
                  path: f.path,
                  state: f.state,
                  reason: f.reason ?? null,
                }),
              ),
      };
    }),
    findings: findingRows.map((f) => {
      const evidence = (f.evidence ?? {}) as { text?: string; title?: string; body?: string };
      return {
        id: f.id,
        turnId: f.turn_id,
        reviewer: f.reviewer ?? null,
        severity: f.severity,
        category: f.category,
        file: f.file,
        line: f.line,
        status: f.status,
        confidence: f.confidence,
        title: evidence.title ?? null,
        body: evidence.body ?? null,
        evidence: evidence.text ?? null,
        commentId: f.external_id === null ? null : Number(f.external_id),
        createdAt: f.created_at as Date,
        feedback: feedbackRows
          .filter((x) => x.finding_id === f.id)
          .map((x) => ({
            id: x.id,
            verdict: x.verdict,
            reason: x.reason,
            login: x.user_id === null ? x.author_login : (logins.get(x.user_id) ?? x.author_login),
            createdAt: x.created_at as Date,
          })),
      };
    }),
    messages: messageRows
      .map((m) => ({
        id: m.id,
        threadId: m.thread_id,
        role: m.role,
        author: m.author_login,
        commentId: m.github_comment_id === null ? null : Number(m.github_comment_id),
        body: latestBody.get(m.id) ?? null,
        versions: versionCount.get(m.id) ?? 0,
        createdAt: m.created_at as Date,
      }))
      .reverse(),
  };
}
