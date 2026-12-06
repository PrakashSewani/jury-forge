// The conversation safety core (ADR-0024 sections 1 and 2; agentic-review-sessions §3; WP 1-26).
// Pure rules over facts the caller has read: who may start a turn, and when a budget stops one. Fail
// closed throughout: a fact that is unknown never grants anything. Nothing here reads a comment's text
// or a display name: identity is a login, an account type, an App id, and GitHub's own association.

/** What GitHub says a user may do in a repository. `null` is "not looked up", never "none". */
export type RepoPermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

export interface TriggerActor {
  login: string;
  /** GitHub's account type: `User`, `Bot`, `Organization`, `Mannequin`. */
  type: string;
  /** The user's numeric id, when the payload had it. */
  id: number | null;
  /** The `author_association` of the comment or review, for a reply. */
  association: string | null;
  /** The repository permission, looked up from the host; `null` when it was not looked up. */
  permission: RepoPermission | null;
}

/** Who Jury Forge is on this host. */
export interface SelfIdentity {
  appId: number;
  /** The App's slug; its bot account is `<slug>[bot]`. */
  slug: string;
  /** The bot user's numeric id, once known. */
  botUserId?: number | null;
}

export type TriggerKind =
  /** A person asked for a review (label, Check Run action, UI). */
  | 'review'
  /** A comment or review in a pull request's conversation. */
  | 'reply'
  /** A review the product would start by itself (opted-in config; not in the MVP's manual-first flow). */
  | 'automatic';

export interface TriggerFacts {
  kind: TriggerKind;
  actor: TriggerActor;
  self: SelfIdentity;
  /** The id of the GitHub App the comment was made through, when it was made through one. */
  performedViaAppId: number | null;
  pr: {
    authorLogin: string | null;
    /** True when the head is in another repository; `null` when the payload did not say. */
    fromFork: boolean | null;
  };
  /**
   * For a reply: the comment is in a thread Jury Forge started, or it mentions Jury Forge. A reply
   * to anything else is a comment between people.
   */
  addressed: boolean;
}

export type SkipReason =
  | 'self'
  | 'bot'
  | 'app_comment'
  | 'no_write_access'
  | 'permission_unknown'
  | 'not_collaborator'
  | 'not_addressed'
  | 'fork'
  | 'fork_unknown';

export type TriggerDecision =
  | {
      action: 'start';
      /** The pull request's content is untrusted code from outside the repository. */
      untrusted: boolean;
    }
  | { action: 'skip'; reason: SkipReason };

const WRITERS: ReadonlySet<string> = new Set(['admin', 'maintain', 'write']);
/** `author_association` values that mark a member of the repository's own side (ADR-0024 section 1). */
const INSIDERS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** True when this actor is Jury Forge itself, by App id, bot user id, or the App's bot login. */
export function isSelf(facts: Pick<TriggerFacts, 'actor' | 'self' | 'performedViaAppId'>): boolean {
  const { actor, self } = facts;
  if (facts.performedViaAppId !== null && facts.performedViaAppId === self.appId) return true;
  if (self.botUserId != null && actor.id !== null && actor.id === self.botUserId) return true;
  return same(actor.login, `${self.slug}[bot]`);
}

/** Whether a turn may start, and if so whether its content is untrusted. */
export function decideTrigger(facts: TriggerFacts): TriggerDecision {
  const { actor, pr } = facts;
  // 1. Loops and bots first: nothing a bot or the product itself says starts a turn.
  if (isSelf(facts)) return { action: 'skip', reason: 'self' };
  if (actor.type !== 'User' || actor.login.endsWith('[bot]'))
    return { action: 'skip', reason: 'bot' };
  if (facts.performedViaAppId !== null) return { action: 'skip', reason: 'app_comment' };

  switch (facts.kind) {
    case 'review': {
      if (actor.permission === null) return { action: 'skip', reason: 'permission_unknown' };
      if (!WRITERS.has(actor.permission)) return { action: 'skip', reason: 'no_write_access' };
      // A writer may ask for a review of a fork's pull request; its content is then untrusted.
      return { action: 'start', untrusted: pr.fromFork !== false };
    }
    case 'automatic': {
      // Fork pull requests are skipped by default (ADR-0024 section 1); unknown is treated as a fork.
      if (pr.fromFork === null) return { action: 'skip', reason: 'fork_unknown' };
      if (pr.fromFork) return { action: 'skip', reason: 'fork' };
      return { action: 'start', untrusted: false };
    }
    case 'reply': {
      if (!facts.addressed) return { action: 'skip', reason: 'not_addressed' };
      const ownPullRequest = pr.authorLogin !== null && same(pr.authorLogin, actor.login);
      const insider = actor.association !== null && INSIDERS.has(actor.association);
      const writer = actor.permission !== null && WRITERS.has(actor.permission);
      // The author of the pull request may answer on it whatever their association; anyone else must
      // be on the repository's side. An unknown association grants nothing.
      if (!ownPullRequest && !insider && !writer)
        return { action: 'skip', reason: 'not_collaborator' };
      return { action: 'start', untrusted: pr.fromFork !== false };
    }
  }
}

// -- Budgets (ADR-0024 section 2) ---------------------------------------------------------------

/** At most this many agent replies in one thread. */
export const MAX_AGENT_REPLIES_PER_THREAD = 6;
/** At most this many turns in one session for one generation. */
export const MAX_TURNS_PER_SESSION_GENERATION = 40;
/** At most this many reply turns by one user in an hour, for one installation. */
export const MAX_REPLY_TURNS_PER_USER_PER_HOUR = 10;

export type BudgetLimit = 'thread' | 'session' | 'user';

export interface BudgetCounts {
  /** Agent replies already posted in this thread. */
  threadAgentReplies: number;
  /** Turns already started in this session for the current generation. */
  sessionTurns: number;
  /** Reply turns this user started in the last hour, across the installation. */
  userReplyTurnsLastHour: number;
  /** A hand-off message was already posted for each limit (so each is said once). */
  handOffPosted: Readonly<Record<BudgetLimit, boolean>>;
}

export type BudgetDecision =
  | { action: 'proceed' }
  | {
      action: 'stop';
      limit: BudgetLimit;
      /** Post the hand-off message; false when it was already posted for this limit. */
      postHandOff: boolean;
    };

/**
 * Whether a reply turn may run. The session budget counts every turn; the thread and user budgets
 * count replies. Reaching a budget stops the turn and says so once.
 */
export function decideBudget(kind: TriggerKind, counts: BudgetCounts): BudgetDecision {
  const stop = (limit: BudgetLimit): BudgetDecision => ({
    action: 'stop',
    limit,
    postHandOff: !counts.handOffPosted[limit],
  });
  for (const n of [counts.threadAgentReplies, counts.sessionTurns, counts.userReplyTurnsLastHour]) {
    if (!Number.isInteger(n) || n < 0)
      throw new RangeError('Budget counts are non-negative integers.');
  }
  if (counts.sessionTurns >= MAX_TURNS_PER_SESSION_GENERATION) return stop('session');
  if (kind === 'reply') {
    if (counts.threadAgentReplies >= MAX_AGENT_REPLIES_PER_THREAD) return stop('thread');
    if (counts.userReplyTurnsLastHour >= MAX_REPLY_TURNS_PER_USER_PER_HOUR) return stop('user');
  }
  return { action: 'proceed' };
}

/**
 * The one message posted when a budget stops a turn. Fixed text: it quotes no comment, no login, and no
 * model output, so nothing a commenter writes can reach it.
 */
export function handOffMessage(limit: BudgetLimit): string {
  const why: Record<BudgetLimit, string> = {
    thread: 'This thread has reached its limit of automated replies.',
    session: 'This pull request has reached its limit of automated turns for the current commits.',
    user: 'Replies from this account have reached the hourly limit for this installation.',
  };
  return `${why[limit]} I'm handing this to a human reviewer and will not reply further here until a maintainer asks again.`;
}
