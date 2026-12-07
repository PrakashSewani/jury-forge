// The in-memory halves of the ports the steps use, so the real steps run without a database or a network: a turn store
// with the runner's semantics, a diff store, and a pull request host that records what is published to it.

import type {
  DiffStore,
  FileAtCommit,
  ForgeAdapter,
  ForgeRepo,
  PublishedReview,
  PullRequestInfo,
  RecordInput,
  ReviewInput,
  StoredStep,
  TerminalTurnStatus,
  TurnRecord,
  TurnStore,
} from '@jury-forge/contracts';

export class MemoryTurnStore implements TurnStore {
  turn: TurnRecord & { stopReason: string | null };
  steps = new Map<string, StoredStep>();
  constructor(turn: TurnRecord) {
    this.turn = { ...turn, stopReason: null };
  }
  async loadTurn() {
    return { ...this.turn };
  }
  async sessionGeneration() {
    return this.turn.generation;
  }
  async beginTurn() {
    if (this.turn.status !== 'queued' && this.turn.status !== 'running') return false;
    this.turn.status = 'running';
    return true;
  }
  async closeOlderTurns() {
    return 0;
  }
  async readStep(_orgId: string, _turnId: string, step: string) {
    return this.steps.get(step) ?? null;
  }
  async recordStep(_orgId: string, _turnId: string, step: StoredStep) {
    const existing = this.steps.get(step.step);
    if (existing) return existing;
    this.steps.set(step.step, step);
    return step;
  }
  async finishTurn(
    _orgId: string,
    _turnId: string,
    status: TerminalTurnStatus,
    stopReason: string | null,
  ) {
    if (this.turn.status !== 'queued' && this.turn.status !== 'running') return false;
    this.turn.status = status;
    this.turn.stopReason = stopReason;
    return true;
  }
}

export function memoryDiffStore(): DiffStore & { last: Uint8Array | null } {
  const stored = new Map<string, Uint8Array>();
  const store = {
    maxBytes: 8 * 1024 * 1024,
    last: null as Uint8Array | null,
    async put(_orgId: string, bytes: Uint8Array) {
      const id = `diff-${stored.size + 1}`;
      stored.set(id, bytes);
      store.last = bytes;
      return { id, size: bytes.byteLength, sha256: `sha-${stored.size}` };
    },
    async get(_orgId: string, id: string) {
      return stored.get(id) ?? null;
    },
  };
  return store;
}

export interface Published {
  body: string;
  comments: { path: string; line: number; startLine?: number; body: string }[];
  externalId: string | undefined;
}

export const HEAD = 'a'.repeat(40);
export const BASE = 'b'.repeat(40);

export function memoryForge(input: {
  diff: string;
  pr: Partial<PullRequestInfo> & { title: string };
  /** Files by path at the base commit. */
  repoFiles: Record<string, string>;
  changedFiles: number;
}): { forge: ForgeAdapter; published: Published[] } {
  const published: Published[] = [];
  const notUsed = () => {
    throw new Error('not used by the eval');
  };
  const forge = {
    async getPullRequest(): Promise<PullRequestInfo> {
      return {
        number: 7,
        body: null,
        state: 'open',
        merged: false,
        draft: false,
        headSha: HEAD,
        baseSha: BASE,
        headRef: 'feature',
        baseRef: 'main',
        author: { login: 'octocat', type: 'User' },
        fromFork: false,
        labels: [],
        changedFiles: input.changedFiles,
        additions: 0,
        deletions: 0,
        ...input.pr,
      };
    },
    async getDiff() {
      return input.diff;
    },
    async getFile(
      _repo: ForgeRepo,
      path: string,
      sha: string,
      max?: number,
    ): Promise<FileAtCommit | null> {
      if (sha !== BASE) return null;
      const content = input.repoFiles[path];
      if (content === undefined) return null;
      const size = Buffer.byteLength(content);
      return max !== undefined && size > max
        ? { path, sha, size, content: '', truncated: true }
        : { path, sha, size, content, truncated: false };
    },
    async listDirectory(_repo: ForgeRepo, path: string, sha: string) {
      if (sha !== BASE) return null;
      const prefix = `${path}/`;
      const names = new Map<string, 'file' | 'dir'>();
      for (const key of Object.keys(input.repoFiles)) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        names.set(rest.split('/')[0] as string, rest.includes('/') ? 'dir' : 'file');
      }
      return names.size === 0
        ? null
        : [...names].map(([name, type]) => ({ path: `${path}/${name}`, type }));
    },
    async findReviewByExternalId(): Promise<PublishedReview | null> {
      return null;
    },
    async createReview(_ref: unknown, review: ReviewInput): Promise<PublishedReview> {
      published.push({
        body: review.body,
        comments: review.comments.map((c) => ({ ...c })),
        externalId: review.externalId,
      });
      return {
        id: 1,
        url: 'https://github.example/review/1',
        commentIds: review.comments.map((_c, i) => 100 + i),
      };
    },
    getCollaboratorPermission: notUsed,
    listLabeledPullRequests: notUsed,
    findLabelActor: notUsed,
    createCheckRun: notUsed,
    findCheckRunByExternalId: notUsed,
    updateCheckRun: notUsed,
    createIssueComment: notUsed,
    findIssueCommentByMarker: notUsed,
    updateIssueComment: notUsed,
    replyToReviewComment: notUsed,
    listReviewThreads: notUsed,
    setThreadResolved: notUsed,
  } as unknown as ForgeAdapter;
  return { forge, published };
}

export type { RecordInput };
