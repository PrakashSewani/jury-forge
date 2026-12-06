// What a GitHub webhook means to Jury Forge (agentic-review-sessions §3; ADR-0024; WP 1-23): the
// event and its payload become one **intent**, or are ignored with a reason. Pure and total: a payload
// of any shape gives an answer, never an exception, because a webhook body is untrusted input (it is
// signed by GitHub, but its contents are what a pull request's author wrote). No decision about whether
// a sender is *allowed* to cause the intent is made here: that is the safety core (WP 1-26).

export const REVIEW_LABEL = 'jury:pr-review';
/** The Check Run action's identifier that asks for a review (spec §3). */
export const REVIEW_ACTION = 'review';
/** GitHub redelivers only recent deliveries; an older one is a replay (security.md T-08). */
/** A comment's text is kept up to this many characters. */
export const INBOUND_COMMENT_MAX_CHARS = 20_000;
export const WEBHOOK_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export interface RepoRef {
  externalId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
}

export interface Sender {
  login: string;
  /** `User`, `Bot`, `Organization`, or another GitHub account type. */
  type: string;
  /** The account's numeric id, when the payload had it. */
  id: number | null;
}

interface PullRequestFacts {
  installationId: number;
  repo: RepoRef;
  prNumber: number;
  sender: Sender;
  /** The pull request's author, when the payload named it. */
  prAuthor: string | null;
  /** True when the head is in another repository; null when the payload did not say. */
  fromFork: boolean | null;
}

export type WebhookIntent =
  /** Someone asked for a review: the `jury:pr-review` label, or the Check Run's `review` action. */
  | ({
      kind: 'review_requested';
      via: 'label' | 'check_run';
      headSha: string | null;
    } & PullRequestFacts)
  /** A pull request appeared or is ready: its Check Run should exist (WP 1-27). No review starts. */
  | ({ kind: 'pr_opened'; headSha: string | null; draft: boolean } & PullRequestFacts)
  /** New commits: the session's generation moves and a stale turn must not publish (WP 1-39). */
  | ({ kind: 'pr_pushed'; headSha: string | null } & PullRequestFacts)
  | ({ kind: 'pr_closed'; merged: boolean } & PullRequestFacts)
  /** A comment, review comment, or review: a reply in an existing session, never a new one (ADR-0024 §1). */
  | ({
      kind: 'reply';
      source: 'issue_comment' | 'review_comment' | 'review';
      commentId: number | null;
      /** GitHub's `author_association` of the author: the safety core's input. */
      association: string | null;
      /** The id of the GitHub App the comment was made through, when it was made through one. */
      performedViaAppId: number | null;
      /** The comment's text as it is now (capped): an untrusted string, kept as context and never as an instruction. */
      body: string | null;
      /** The comment this one replies to, for a review comment in a thread. */
      inReplyToId: number | null;
      /** This delivery is an edit of a comment that already existed. */
      edited: boolean;
    } & PullRequestFacts)
  | {
      kind: 'installation_changed';
      installationId: number;
      action: 'deleted' | 'suspend' | 'unsuspend' | 'created';
    }
  | { kind: 'repositories_changed'; installationId: number; added: RepoRef[]; removed: RepoRef[] }
  | { kind: 'ping' }
  | { kind: 'ignored'; reason: string };

export type IntentKind = WebhookIntent['kind'];

/** The short label stored next to a delivery: the kind, or `ignored:<reason>`. */
export function intentLabel(intent: WebhookIntent): string {
  return intent.kind === 'ignored' ? `ignored:${intent.reason}` : intent.kind;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const str = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

function repoOf(value: unknown): RepoRef | null {
  const repo = obj(value);
  const externalId = num(repo?.['id']);
  const fullName = str(repo?.['full_name']);
  if (repo === null || externalId === null || fullName === null) return null;
  return {
    externalId,
    fullName,
    private: repo['private'] === true,
    defaultBranch: str(repo['default_branch']),
  };
}

/** A comment's text, capped; null when there is none. */
function bodyOf(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, INBOUND_COMMENT_MAX_CHARS) : null;
}

function senderOf(value: unknown): Sender | null {
  const sender = obj(value);
  const login = str(sender?.['login']);
  return sender === null || login === null
    ? null
    : { login, type: str(sender['type']) ?? 'User', id: num(sender['id']) };
}

/** Whether a pull request's head repository is not its base repository; null when it cannot be told. */
function forkOf(pr: Json | null): boolean | null {
  const head = obj(pr?.['head']);
  const base = obj(pr?.['base']);
  if (head === null || base === null) return null;
  const baseId = num(obj(base['repo'])?.['id']);
  if (baseId === null) return null;
  // A deleted fork leaves a null head repository: it was a fork.
  if (head['repo'] === null) return true;
  const headId = num(obj(head['repo'])?.['id']);
  return headId === null ? null : headId !== baseId;
}

/** The facts every pull-request-shaped intent needs, or the reason there are none. */
function facts(
  payload: Json,
  prNumber: number | null,
  pr: Json | null = null,
  authorOf: Json | null = pr,
): PullRequestFacts | string {
  const installationId = num(obj(payload['installation'])?.['id']);
  const repo = repoOf(payload['repository']);
  const sender = senderOf(payload['sender']);
  if (installationId === null) return 'no_installation';
  if (repo === null) return 'no_repository';
  if (sender === null) return 'no_sender';
  if (prNumber === null) return 'no_pull_request';
  return {
    installationId,
    repo,
    prNumber,
    sender,
    prAuthor: str(obj(authorOf?.['user'])?.['login']),
    fromFork: forkOf(pr),
  };
}

/** Maps one delivery to its intent. Never throws. */
export function intentOf(event: string, payloadValue: unknown): WebhookIntent {
  const payload = obj(payloadValue);
  if (payload === null) return { kind: 'ignored', reason: 'not_an_object' };
  const action = str(payload['action']);
  const ignored = (reason: string): WebhookIntent => ({ kind: 'ignored', reason });

  switch (event) {
    case 'ping':
      return { kind: 'ping' };

    case 'pull_request': {
      const pr = obj(payload['pull_request']);
      const f = facts(payload, num(payload['number']) ?? num(pr?.['number']), pr);
      if (typeof f === 'string') return ignored(f);
      const headSha = str(obj(pr?.['head'])?.['sha']);
      const draft = pr?.['draft'] === true;
      switch (action) {
        case 'labeled':
          return str(obj(payload['label'])?.['name']) === REVIEW_LABEL
            ? { kind: 'review_requested', via: 'label', headSha, ...f }
            : ignored('other_label');
        case 'opened':
        case 'reopened':
        case 'ready_for_review':
          return { kind: 'pr_opened', headSha, draft, ...f };
        case 'synchronize':
          return { kind: 'pr_pushed', headSha, ...f };
        case 'closed':
          return { kind: 'pr_closed', merged: pr?.['merged'] === true, ...f };
        default:
          return ignored(`pull_request_${action ?? 'unknown'}`);
      }
    }

    case 'check_run': {
      if (action !== 'requested_action') return ignored(`check_run_${action ?? 'unknown'}`);
      if (str(obj(payload['requested_action'])?.['identifier']) !== REVIEW_ACTION)
        return ignored('other_action');
      const run = obj(payload['check_run']);
      const pulls = Array.isArray(run?.['pull_requests'])
        ? (run['pull_requests'] as unknown[])
        : [];
      const f = facts(payload, num(obj(pulls[0])?.['number']), obj(pulls[0]));
      if (typeof f === 'string') return ignored(f);
      return { kind: 'review_requested', via: 'check_run', headSha: str(run?.['head_sha']), ...f };
    }

    case 'check_suite': {
      if (action !== 'requested' && action !== 'rerequested')
        return ignored(`check_suite_${action ?? 'unknown'}`);
      const suite = obj(payload['check_suite']);
      const pulls = Array.isArray(suite?.['pull_requests'])
        ? (suite['pull_requests'] as unknown[])
        : [];
      const f = facts(payload, num(obj(pulls[0])?.['number']), obj(pulls[0]));
      if (typeof f === 'string') return ignored(f);
      return { kind: 'pr_opened', headSha: str(suite?.['head_sha']), draft: false, ...f };
    }

    case 'issue_comment':
    case 'pull_request_review_comment':
    case 'pull_request_review': {
      const created =
        event === 'pull_request_review' ? action === 'submitted' : action === 'created';
      // An edit is a new version of a comment that already exists (ADR-0024 section 3).
      const edited = action === 'edited';
      if (!created && !edited) return ignored(`${event}_${action ?? 'unknown'}`);
      const issue = obj(payload['issue']);
      if (event === 'issue_comment' && obj(issue?.['pull_request']) === null)
        return ignored('comment_on_issue');
      const pr = obj(payload['pull_request']);
      const f = facts(payload, num(pr?.['number']) ?? num(issue?.['number']), pr, pr ?? issue);
      if (typeof f === 'string') return ignored(f);
      const comment = obj(payload['comment']) ?? obj(payload['review']);
      if (str(comment?.['body']) === null && event === 'pull_request_review')
        return ignored('empty_review');
      return {
        kind: 'reply',
        source:
          event === 'issue_comment'
            ? 'issue_comment'
            : event === 'pull_request_review'
              ? 'review'
              : 'review_comment',
        commentId: num(comment?.['id']),
        association:
          str(comment?.['author_association']) ?? str(obj(pr?.['user'])?.['author_association']),
        performedViaAppId: num(obj(comment?.['performed_via_github_app'])?.['id']),
        body: bodyOf(comment?.['body']),
        inReplyToId: num(comment?.['in_reply_to_id']),
        edited,
        ...f,
      };
    }

    case 'installation': {
      const installationId = num(obj(payload['installation'])?.['id']);
      if (installationId === null) return ignored('no_installation');
      if (
        action === 'deleted' ||
        action === 'suspend' ||
        action === 'unsuspend' ||
        action === 'created'
      ) {
        return { kind: 'installation_changed', installationId, action };
      }
      return ignored(`installation_${action ?? 'unknown'}`);
    }

    case 'installation_repositories': {
      const installationId = num(obj(payload['installation'])?.['id']);
      if (installationId === null) return ignored('no_installation');
      const list = (key: string): RepoRef[] =>
        (Array.isArray(payload[key]) ? (payload[key] as unknown[]) : [])
          .map(repoOf)
          .filter((repo): repo is RepoRef => repo !== null);
      return {
        kind: 'repositories_changed',
        installationId,
        added: list('repositories_added'),
        removed: list('repositories_removed'),
      };
    }

    default:
      return ignored('unsupported_event');
  }
}

/**
 * The time an event says it happened, for the replay window; null when the payload carries none (then
 * the delivery id's uniqueness is the only defence, and GitHub's own redelivery window applies).
 */
export function eventTime(event: string, payloadValue: unknown): Date | null {
  const payload = obj(payloadValue);
  if (payload === null) return null;
  const candidates: unknown[] = [
    obj(payload['comment'])?.['updated_at'],
    obj(payload['review'])?.['submitted_at'],
    obj(payload['check_run'])?.['started_at'],
    obj(payload['check_suite'])?.['updated_at'],
    obj(payload['pull_request'])?.['updated_at'],
    obj(payload['installation'])?.['updated_at'],
  ];
  for (const value of candidates) {
    const text = str(value);
    if (text === null) continue;
    const at = new Date(text);
    if (!Number.isNaN(at.getTime())) return at;
  }
  return event === 'ping' ? null : null;
}

/** True when the event is older than the replay window at `now` (a future time is not old). */
export function isStale(at: Date | null, now: Date): boolean {
  return at !== null && now.getTime() - at.getTime() > WEBHOOK_MAX_AGE_MS;
}
