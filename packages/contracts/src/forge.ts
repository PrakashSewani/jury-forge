// The `ForgeAdapter` port (technical-approach §3.7; ADR-0024; WP 1-24): everything the review pipeline
// needs from a code host, in the host's own words removed. GitHub is the first implementation
// (`packages/forge`); GitLab, Gitea, and GitHub Enterprise are ports against the same contract suite.
// Nothing here names GitHub: a pull request, its diff, a file at a commit, a check, a review with inline
// comments, a comment, and a review thread that a person can resolve.
//
// Every call is on behalf of one installation, so a token is never shared across repositories of
// another account. Failures are `ForgeError` with a stable code; a message never holds the host's text.

export interface ForgeRepo {
  /** The host's id of the installation acting (GitHub: the App installation id). */
  installationId: number;
  owner: string;
  name: string;
}

export interface PullRef {
  repo: ForgeRepo;
  number: number;
}

export interface ForgeActor {
  login: string;
  /** `User`, `Bot`, or another account type. */
  type: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  author: ForgeActor;
  /** The head branch lives in another repository (a fork): untrusted code (ADR-0024). */
  fromFork: boolean;
  labels: string[];
  changedFiles: number;
  additions: number;
  deletions: number;
}

export interface FileAtCommit {
  path: string;
  /** The commit the file was read at. */
  sha: string;
  /** Bytes in the repository. */
  size: number;
  /** UTF-8 text; empty when `truncated`. */
  content: string;
  /** The file is larger than the cap and its text was not read. */
  truncated: boolean;
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed';
export type CheckConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'timed_out'
  | 'action_required';

export interface CheckAction {
  /** At most 20 characters of label and 20 of identifier (the host's limits). */
  identifier: string;
  label: string;
  description: string;
}

export interface CheckRunInput {
  name: string;
  headSha: string;
  status: CheckStatus;
  /** Required when `completed`. */
  conclusion?: CheckConclusion;
  title: string;
  summary: string;
  text?: string;
  actions?: readonly CheckAction[];
  /** The page the check's "Details" link opens (the session view, from the stored origin). */
  detailsUrl?: string;
  /** Our own id for this check, so a retry finds it instead of making another. */
  externalId?: string;
}

export interface ReviewComment {
  path: string;
  /** The line in the new file (the right side of the diff). */
  line: number;
  /** For a comment on several lines: the first, with `line` the last. */
  startLine?: number;
  body: string;
}

export interface ReviewInput {
  /** The commit the review is about: a comment on any other commit is refused by the host. */
  headSha: string;
  body: string;
  comments: readonly ReviewComment[];
  /** Our own id, written into the review so a retry finds it (`findReviewByExternalId`). */
  externalId?: string;
}

export interface PublishedReview {
  id: number;
  url: string;
  commentIds: number[];
}

export interface ThreadComment {
  id: number;
  author: ForgeActor;
  body: string;
  createdAt: string;
}

export interface ReviewThread {
  /** The host's id for the thread (GitHub: a GraphQL node id). */
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: ThreadComment[];
}

export type ForgeErrorCode =
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'validation'
  | 'conflict'
  | 'too_large'
  | 'unavailable';

export class ForgeError extends Error {
  override name = 'ForgeError';
  readonly code: ForgeErrorCode;
  readonly status: number | null;
  /** How long the host asked callers to wait (`Retry-After`), in seconds. */
  readonly retryAfterSeconds: number | null;
  constructor(
    code: ForgeErrorCode,
    message: string,
    options: { status?: number | null; retryAfterSeconds?: number | null } = {},
  ) {
    super(message);
    this.code = code;
    this.status = options.status ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }
}

/** What the host says a user may do in a repository (`none` when they have no access). */
export type ForgePermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

export interface ForgeAdapter {
  /** Open pull requests of a repository that carry a label (numbers only; read each for its facts). */
  listLabeledPullRequests(repo: ForgeRepo, label: string): Promise<number[]>;
  /** Who applied the label most recently, or null when the host's history does not say. */
  findLabelActor(
    ref: PullRef,
    label: string,
  ): Promise<{ login: string; type: string; id: number | null } | null>;
  /** A user's permission in a repository: the safety core's check for who may ask for a review. */
  getCollaboratorPermission(repo: ForgeRepo, login: string): Promise<ForgePermission>;
  getPullRequest(ref: PullRef): Promise<PullRequestInfo>;
  /** The unified diff of the pull request at its head. */
  getDiff(ref: PullRef): Promise<string>;
  /** A file at a commit, or null when it does not exist there. */
  getFile(
    repo: ForgeRepo,
    path: string,
    sha: string,
    maxBytes?: number,
  ): Promise<FileAtCommit | null>;
  /** The entries of a directory at a commit, or null when there is no such directory. */
  listDirectory(
    repo: ForgeRepo,
    path: string,
    sha: string,
  ): Promise<{ path: string; type: 'file' | 'dir' }[] | null>;
  createCheckRun(repo: ForgeRepo, input: CheckRunInput): Promise<{ id: number }>;
  /** A check run on this commit with this name and our `externalId`, or null: a retry finds, not repeats. */
  findCheckRunByExternalId(
    repo: ForgeRepo,
    headSha: string,
    name: string,
    externalId: string,
  ): Promise<{ id: number } | null>;
  updateCheckRun(repo: ForgeRepo, id: number, input: Partial<CheckRunInput>): Promise<void>;
  /** One review with its inline comments, as a plain comment review (never an approval). */
  createReview(ref: PullRef, input: ReviewInput): Promise<PublishedReview>;
  /** A review this instance published earlier with this `externalId`, or null. */
  findReviewByExternalId(ref: PullRef, externalId: string): Promise<PublishedReview | null>;
  createIssueComment(ref: PullRef, body: string): Promise<{ id: number }>;
  /**
   * An issue comment on the pull request whose body holds `marker`, **written by `authorLogin`** (the
   * App's bot): a comment from anyone else with the marker is ignored, so nobody can make the product
   * edit their comment.
   */
  findIssueCommentByMarker(
    ref: PullRef,
    marker: string,
    authorLogin: string,
  ): Promise<{ id: number; body: string } | null>;
  updateIssueComment(repo: ForgeRepo, id: number, body: string): Promise<void>;
  replyToReviewComment(ref: PullRef, inReplyTo: number, body: string): Promise<{ id: number }>;
  listReviewThreads(ref: PullRef): Promise<ReviewThread[]>;
  setThreadResolved(repo: ForgeRepo, threadId: string, resolved: boolean): Promise<void>;
}

/**
 * The write gate of one installation (ADR-0024 section 7; WP 1-25): what keeps every worker to at
 * most one mutation a second and holds writes off after GitHub limits the installation. The store
 * implements it durably, so the rule holds across processes; the paced adapter only calls it.
 */
export interface WriteGate {
  /** Takes the next write slot; resolves with the milliseconds to wait before using it (0 when free). */
  reserve(): Promise<number>;
  /** Records that GitHub limited the installation; resolves with the seconds writes are held off. */
  limited(retryAfterSeconds: number | null): Promise<number>;
  /** Records a write that went through, ending a run of limits. */
  succeeded(): Promise<void>;
}
