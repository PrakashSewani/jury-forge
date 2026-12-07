// The owner's read API on sessions (v1-ui: the inbox and the session detail; WP 1-42). Owner only, with the session
// cookie; read-only and never cached. Filters and the page cursor are checked before they reach the database, a
// finding's text is data (the page shows it as text), and links to GitHub are built from the installation's own base
// URL and the repository's name, never from anything a person wrote.

import {
  instanceOrgId,
  listSessions,
  readSession,
  type SessionDetail,
  type SessionListItem,
  type Store,
} from '@jury-forge/store';
import type { AuthService } from './auth-service.ts';
import { SetupProblem } from './setup-service.ts';

const STATES = ['created', 'active', 'waiting_for_user', 'resolved', 'archived'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

const invalid = (what: string) =>
  new SetupProblem(400, 'invalid_request', `The request is not valid: ${what}.`, {
    problems: [what],
  });
const notFound = () => new SetupProblem(404, 'session_not_found', 'No such session.');

export function encodeCursor(after: { activityAt: Date; id: string }): string {
  return Buffer.from(`${after.activityAt.toISOString()}|${after.id}`).toString('base64url');
}

export function decodeCursor(cursor: string): { activityAt: Date; id: string } | null {
  if (cursor.length > 200) return null;
  const [iso, id, ...rest] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || iso === undefined || id === undefined || !UUID.test(id)) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) || at.toISOString() !== iso ? null : { activityAt: at, id };
}

const prUrl = (baseUrl: string, repo: string, number: number) =>
  `${baseUrl}/${repo}/pull/${number}`;

function listView(s: SessionListItem) {
  return {
    id: s.id,
    repo: s.repo,
    pr_number: s.prNumber,
    pr_url: prUrl(s.baseUrl, s.repo, s.prNumber),
    state: s.state,
    generation: s.generation,
    needs_human_reason: s.needsHumanReason,
    created_at: s.createdAt.toISOString(),
    activity_at: s.activityAt.toISOString(),
    latest_turn:
      s.latestTurn === null
        ? null
        : {
            id: s.latestTurn.id,
            status: s.latestTurn.status,
            stop_reason: s.latestTurn.stopReason,
            trigger: s.latestTurn.trigger,
            intent: s.latestTurn.intent,
          },
    findings: s.findings,
  };
}

function detailView(d: SessionDetail) {
  const url = prUrl(d.session.baseUrl, d.session.repo, d.session.prNumber);
  const iso = (date: Date | null) => (date === null ? null : date.toISOString());
  return {
    session: {
      id: d.session.id,
      repo: d.session.repo,
      pr_number: d.session.prNumber,
      pr_url: url,
      state: d.session.state,
      generation: d.session.generation,
      head_sha: d.session.headSha,
      needs_human_reason: d.session.needsHumanReason,
      created_at: iso(d.session.createdAt),
      last_turn_at: iso(d.session.lastTurnAt),
    },
    turns: d.turns.map((t) => ({
      id: t.id,
      generation: t.generation,
      trigger: t.trigger,
      intent: t.intent,
      actor_login: t.actorLogin,
      status: t.status,
      stop_reason: t.stopReason,
      created_at: iso(t.createdAt),
      started_at: iso(t.startedAt),
      finished_at: iso(t.finishedAt),
      tokens: t.tokens,
      cost_micros: t.costMicros,
      route: t.route,
      steps: t.steps,
      coverage: t.coverage,
    })),
    findings: d.findings.map((f) => ({
      id: f.id,
      turn_id: f.turnId,
      reviewer: f.reviewer,
      severity: f.severity,
      category: f.category,
      file: f.file,
      line: f.line,
      status: f.status,
      confidence: f.confidence,
      title: f.title,
      body: f.body,
      evidence: f.evidence,
      comment_url: f.commentId === null ? null : `${url}#discussion_r${f.commentId}`,
      created_at: iso(f.createdAt),
      feedback: f.feedback.map((x) => ({
        id: x.id,
        verdict: x.verdict,
        reason: x.reason,
        login: x.login,
        created_at: iso(x.createdAt),
      })),
    })),
    messages: d.messages.map((m) => ({
      id: m.id,
      thread_id: m.threadId,
      role: m.role,
      author: m.author,
      comment_url: m.commentId === null ? null : `${url}#discussion_r${m.commentId}`,
      body: m.body,
      versions: m.versions,
      created_at: iso(m.createdAt),
    })),
  };
}

export class SessionsService {
  readonly #store: Store;
  readonly #auth: Pick<AuthService, 'requireOwner'>;

  constructor(options: { store: Store; auth: Pick<AuthService, 'requireOwner'> }) {
    this.#store = options.store;
    this.#auth = options.auth;
  }

  async list(token: string | undefined, query: Record<string, unknown>) {
    await this.#auth.requireOwner(token);
    const text = (key: string): string | undefined => {
      const v = query[key];
      if (v === undefined || v === '') return undefined;
      if (typeof v !== 'string') throw invalid(`${key} must be text`);
      return v;
    };
    const state = text('state');
    if (state !== undefined && !(STATES as readonly string[]).includes(state))
      throw invalid('state is not one of the known states');
    const repo = text('repo');
    if (repo !== undefined && !REPO.test(repo)) throw invalid('repo must look like owner/name');
    const limitText = text('limit');
    const limit = limitText === undefined ? undefined : Number(limitText);
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100))
      throw invalid('limit must be a whole number from 1 to 100');
    const cursor = text('cursor');
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    if (after === null) throw invalid('cursor is not one this server gave');
    const page = await listSessions(this.#store, await instanceOrgId(this.#store), {
      state,
      repo,
      limit,
      after,
    });
    return {
      sessions: page.sessions.map(listView),
      next_cursor: page.next === null ? null : encodeCursor(page.next),
    };
  }

  async detail(token: string | undefined, id: string) {
    await this.#auth.requireOwner(token);
    if (!UUID.test(id)) throw notFound();
    const found = await readSession(this.#store, await instanceOrgId(this.#store), id);
    if (found === null) throw notFound();
    return detailView(found);
  }
}
