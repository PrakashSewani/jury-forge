// A fake GitHub API on loopback for the forge adapter's contract tests and the later work that
// publishes to a pull request (WP 1-24; Check Runs, reviews, and the reconciler reuse it). It keeps
// pull requests, files at commits, check runs, reviews, comments, and review threads in memory, and
// answers the REST and GraphQL calls the adapter makes in the shapes GitHub's API reference documents.
// It is not a recording of GitHub: no account was used, and where GitHub's behaviour is subtle (which
// lines of a diff accept a comment) it is simplified and says so. Test code only.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeFile {
  content: string;
}

export interface FakePull {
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
  author: { login: string; type: string };
  fork: boolean;
  labels: string[];
  diff: string;
  /** The paths the diff touches: the only ones a review comment may name. */
  diffPaths: string[];
}

interface Comment {
  id: number;
  /** The pull request an issue comment is on; null for a review comment. */
  issue: number | null;
  threadId: string | null;
  reviewId: number | null;
  path: string | null;
  line: number | null;
  body: string;
  author: { login: string; type: string };
  createdAt: string;
}

interface Thread {
  id: string;
  pull: number;
  resolved: boolean;
  path: string;
  line: number;
}

export interface FakeRequest {
  /** When the request arrived, in milliseconds. */
  at: number;
  method: string;
  path: string;
  accept: string | undefined;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

export interface FakeFailure {
  /** `METHOD /path` pattern: a string the request line includes, or a regular expression. */
  match: string | RegExp;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** How many requests it fails; default every one. */
  times?: number;
  /**
   * The request is applied first and the failure is what is answered: a write that went through whose reply was lost, so
   * the caller sees an error for something that happened. Default: the request is refused and nothing changes.
   */
  afterApply?: boolean;
}

export interface FakeDelay {
  /** `METHOD /path` pattern, as for a failure. */
  match: string | RegExp;
  /** How long the request is held before it is handled. */
  ms: number;
  /** How many requests it holds; default every one. */
  times?: number;
}

export interface FakeGithubApi {
  readonly url: string;
  readonly requests: FakeRequest[];
  readonly pulls: Map<number, FakePull>;
  files: Map<string, FakeFile>;
  checkRuns: Record<string, unknown>[];
  /** `labeled` events in order, as the issue events API lists them. */
  labelEvents: {
    pull: number;
    label: string;
    actor: { login: string; type: string; id: number };
  }[];
  /** Repository roles by login; a login not listed is not a collaborator (404, as on a private repository). */
  roles: Map<string, string>;
  reviews: { id: number; pull: number; body: string; commitId: string }[];
  comments: Comment[];
  threads: Thread[];
  /** Tokens issued so far, for expiry tests. */
  tokensIssued: number;
  tokenTtlMs: number;
  addPull(over?: Partial<FakePull>): FakePull;
  fail(failure: FakeFailure): void;
  /** Holds matching requests for a while before handling them: a slow host, with the caller waiting. */
  delay(rule: FakeDelay): void;
  /** How many requests are being held right now. */
  readonly held: number;
  clear(): void;
  stop(): Promise<void>;
}

const ISO = () => new Date().toISOString();

export async function startFakeGithubApi(owner = 'acme', repo = 'orders'): Promise<FakeGithubApi> {
  const state = {
    pulls: new Map<number, FakePull>(),
    files: new Map<string, FakeFile>(),
    checkRuns: [] as Record<string, unknown>[],
    roles: new Map<string, string>(),
    labelEvents: [] as FakeGithubApi['labelEvents'],
    reviews: [] as FakeGithubApi['reviews'],
    comments: [] as Comment[],
    threads: [] as Thread[],
    requests: [] as FakeRequest[],
    failures: [] as (FakeFailure & { used: number })[],
    delays: [] as (FakeDelay & { used: number })[],
    held: 0,
    valid: new Set<string>(),
    nextId: 1000,
    tokensIssued: 0,
    tokenTtlMs: 3_600_000,
  };
  const id = () => (state.nextId += 1);
  const full = `${owner}/${repo}`;

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const line = `${request.method ?? 'GET'} ${new URL(request.url ?? '/', 'http://fake').pathname}`;
      const delay = state.delays.find(
        (d) =>
          (typeof d.match === 'string' ? line.includes(d.match) : d.match.test(line)) &&
          d.used < (d.times ?? Infinity),
      );
      if (delay === undefined) return handle(request, response, raw);
      delay.used += 1;
      state.held += 1;
      setTimeout(() => {
        state.held -= 1;
        handle(request, response, raw);
      }, delay.ms);
    });
  });

  function handle(request: IncomingMessage, response: ServerResponse, raw: string) {
    const url = new URL(request.url ?? '/', 'http://fake');
    const method = request.method ?? 'GET';
    let body: Record<string, unknown> = {};
    try {
      body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      body = {};
    }
    const accept = request.headers.accept;
    state.requests.push({
      at: Date.now(),
      method,
      path: url.pathname + url.search,
      accept,
      authorization: request.headers.authorization,
      body,
    });
    // Set by a failure that is applied first (`afterApply`): the state changes, and this is what the caller is told.
    let replaceReply: { status: number; payload: unknown; headers: Record<string, string> } | null =
      null;
    const send = (
      status: number,
      payload: unknown,
      headers: Record<string, string> = {},
      type = 'application/json',
    ) => {
      if (replaceReply !== null) {
        ({ status, payload, headers } = replaceReply);
        type = 'application/json';
      }
      response.writeHead(status, { 'content-type': type, ...headers });
      response.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    const line = `${method} ${url.pathname}`;
    const failure = state.failures.find(
      (f) =>
        (typeof f.match === 'string' ? line.includes(f.match) : f.match.test(line)) &&
        f.used < (f.times ?? Infinity),
    );
    if (failure !== undefined) {
      failure.used += 1;
      const reply = {
        status: failure.status,
        payload: failure.body ?? { message: `fake ${failure.status}` },
        headers: failure.headers ?? {},
      };
      if (failure.afterApply !== true) return send(reply.status, reply.payload, reply.headers);
      // Applied, then lost: everything below runs and changes the state, and what it answers is replaced by the failure.
      replaceReply = reply;
    }

    const auth = request.headers.authorization ?? '';
    const token = auth.replace(/^(?:token|Bearer)\s+/i, '');
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (method === 'POST' && tokenMatch !== null) {
      if (token === '') return send(401, { message: 'Bad credentials' });
      state.tokensIssued += 1;
      const issued = `ghs_fake${state.tokensIssued}`;
      state.valid.add(issued);
      return send(201, {
        token: issued,
        expires_at: new Date(Date.now() + state.tokenTtlMs).toISOString(),
        permissions: { pull_requests: 'write', checks: 'write', contents: 'read' },
      });
    }
    if (!state.valid.has(token)) return send(401, { message: 'Bad credentials' });

    if (method === 'POST' && url.pathname === '/graphql') return graphql(body, send);

    const m = (re: RegExp) => re.exec(url.pathname);
    const base = `/repos/${full}`;
    if (!url.pathname.startsWith(base) && !url.pathname.startsWith('/repos/'))
      return send(404, { message: 'Not Found' });
    if (!url.pathname.startsWith(base)) return send(404, { message: 'Not Found' });
    const rest = url.pathname.slice(base.length);

    let r = m(new RegExp(`^${base}/pulls/(\\d+)$`));
    if (method === 'GET' && r !== null) {
      const pull = state.pulls.get(Number(r[1]));
      if (pull === undefined) return send(404, { message: 'Not Found' });
      if (accept?.includes('diff')) return send(200, pull.diff, {}, 'application/vnd.github.diff');
      return send(200, pullJson(pull));
    }

    r = /^\/contents\/(.+)$/.exec(rest);
    if (method === 'GET' && r !== null) {
      const path = decodeURIComponent(r[1] as string);
      // A directory: every file at this commit whose path starts with it, one level at a time.
      const ref = url.searchParams.get('ref');
      const prefix = `${ref}:${path.replace(/\/$/, '')}/`;
      const below = [...state.files.keys()].filter((k) => k.startsWith(prefix));
      if (below.length > 0 && !state.files.has(`${ref}:${path}`)) {
        const names = new Map<string, 'file' | 'dir'>();
        for (const key of below) {
          const restPath = key.slice(prefix.length);
          const first = restPath.split('/')[0] as string;
          names.set(first, restPath.includes('/') ? 'dir' : 'file');
        }
        return send(
          200,
          [...names].map(([name, type]) => ({
            name,
            path: `${prefix.slice(`${ref}:`.length)}${name}`,
            type,
          })),
        );
      }
      const file = state.files.get(`${url.searchParams.get('ref')}:${path}`);
      if (file === undefined) return send(404, { message: 'Not Found' });
      const size = Buffer.byteLength(file.content);
      if (accept?.includes('raw')) return send(200, file.content, {}, 'application/vnd.github.raw');
      return send(200, {
        type: 'file',
        encoding: 'base64',
        size,
        name: path.split('/').pop(),
        path,
        sha: 'blobsha',
        content: Buffer.from(file.content)
          .toString('base64')
          .replace(/(.{60})/g, '$1\n'),
      });
    }

    if (method === 'GET' && rest === '/issues') {
      const label = url.searchParams.get('labels');
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const hits = [...state.pulls.values()].filter(
        (x) => x.state === 'open' && (label === null || x.labels.includes(label)),
      );
      return send(
        200,
        hits
          .slice((page - 1) * per, page * per)
          .map((x) => ({ number: x.number, pull_request: { url: 'x' } })),
      );
    }
    r = /^\/issues\/(\d+)\/events$/.exec(rest);
    if (method === 'GET' && r !== null) {
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const all = state.labelEvents.filter((e) => e.pull === Number(r?.[1]));
      return send(
        200,
        all
          .slice((page - 1) * per, page * per)
          .map((e) => ({ event: 'labeled', label: { name: e.label }, actor: e.actor })),
      );
    }
    r = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (method === 'GET' && r !== null) {
      const role = state.roles.get(decodeURIComponent(r[1] as string));
      if (role === undefined) return send(404, { message: 'Not Found' });
      // GitHub's older `permission` field folds maintain into write and triage into read.
      const folded = role === 'maintain' ? 'write' : role === 'triage' ? 'read' : role;
      return send(200, { permission: folded, role_name: role, user: { login: r[1] } });
    }

    if (method === 'POST' && rest === '/check-runs') {
      const run = { id: id(), ...body, status: body['status'] ?? 'queued' };
      state.checkRuns.push(run);
      return send(201, run);
    }
    r = /^\/check-runs\/(\d+)$/.exec(rest);
    if (method === 'PATCH' && r !== null) {
      const run = state.checkRuns.find((c) => c['id'] === Number(r?.[1]));
      if (run === undefined) return send(404, { message: 'Not Found' });
      Object.assign(run, body);
      return send(200, run);
    }

    r = /^\/pulls\/(\d+)\/reviews$/.exec(rest);
    if (r !== null) {
      const number = Number(r[1]);
      const pull = state.pulls.get(number);
      if (pull === undefined) return send(404, { message: 'Not Found' });
      if (method === 'GET') {
        const page = Number(url.searchParams.get('page') ?? 1);
        const per = Number(url.searchParams.get('per_page') ?? 30);
        const all = state.reviews.filter((x) => x.pull === number);
        return send(
          200,
          all.slice((page - 1) * per, page * per).map((x) => ({
            id: x.id,
            body: x.body,
            commit_id: x.commitId,
            html_url: `https://github.example/${full}/pull/${number}#pullrequestreview-${x.id}`,
            user: { login: 'jury-forge[bot]', type: 'Bot' },
          })),
        );
      }
      if (method === 'POST') {
        if (body['commit_id'] !== pull.headSha)
          return send(422, {
            message: 'Unprocessable Entity',
            errors: ['commit_id is not the latest commit'],
          });
        if (body['event'] !== 'COMMENT')
          return send(422, { message: 'This product publishes comment reviews only' });
        const comments =
          (body['comments'] as { path: string; line: number; body: string }[] | undefined) ?? [];
        for (const c of comments) {
          if (!pull.diffPaths.includes(c.path))
            return send(422, {
              message: 'Unprocessable Entity',
              errors: [`Pull request review thread path is not part of the diff: ${c.path}`],
            });
          if (!Number.isInteger(c.line) || c.line < 1)
            return send(422, { message: 'line must be a positive integer' });
        }
        const reviewId = id();
        state.reviews.push({
          id: reviewId,
          pull: number,
          body: String(body['body'] ?? ''),
          commitId: pull.headSha,
        });
        for (const c of comments) {
          const threadId = `PRRT_${id()}`;
          state.threads.push({
            id: threadId,
            pull: number,
            resolved: false,
            path: c.path,
            line: c.line,
          });
          state.comments.push({
            id: id(),
            issue: null,
            threadId,
            reviewId,
            path: c.path,
            line: c.line,
            body: c.body,
            author: { login: 'jury-forge[bot]', type: 'Bot' },
            createdAt: ISO(),
          });
        }
        return send(200, {
          id: reviewId,
          html_url: `https://github.example/${full}/pull/${number}#pullrequestreview-${reviewId}`,
        });
      }
    }
    r = /^\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/.exec(rest);
    if (method === 'GET' && r !== null) {
      return send(
        200,
        state.comments.filter((c) => c.reviewId === Number(r?.[2])).map((c) => ({ id: c.id })),
      );
    }
    r = /^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(rest);
    if (method === 'POST' && r !== null) {
      const parent = state.comments.find((c) => c.id === Number(r?.[2]));
      if (parent === undefined) return send(404, { message: 'Not Found' });
      const reply: Comment = {
        id: id(),
        issue: null,
        threadId: parent.threadId,
        reviewId: null,
        path: parent.path,
        line: parent.line,
        body: String(body['body'] ?? ''),
        author: { login: 'jury-forge[bot]', type: 'Bot' },
        createdAt: ISO(),
      };
      state.comments.push(reply);
      return send(201, { id: reply.id });
    }
    r = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (method === 'GET' && r !== null) {
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const all = state.comments.filter((c) => c.issue === Number(r?.[1]));
      return send(
        200,
        all.slice((page - 1) * per, page * per).map((c) => ({
          id: c.id,
          body: c.body,
          user: { login: c.author.login, type: c.author.type },
          created_at: c.createdAt,
        })),
      );
    }
    r = /^\/commits\/([^/]+)\/check-runs$/.exec(rest);
    if (method === 'GET' && r !== null) {
      const name = url.searchParams.get('check_name');
      const runs = state.checkRuns.filter(
        (c) =>
          c['head_sha'] === decodeURIComponent(r?.[1] as string) &&
          (name === null || c['name'] === name),
      );
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      return send(200, {
        total_count: runs.length,
        check_runs: runs.slice((page - 1) * per, page * per),
      });
    }
    r = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (method === 'POST' && r !== null) {
      if (!state.pulls.has(Number(r[1]))) return send(404, { message: 'Not Found' });
      const comment: Comment = {
        id: id(),
        issue: Number(r[1]),
        threadId: null,
        reviewId: null,
        path: null,
        line: null,
        body: String(body['body'] ?? ''),
        author: { login: 'jury-forge[bot]', type: 'Bot' },
        createdAt: ISO(),
      };
      state.comments.push(comment);
      return send(201, { id: comment.id });
    }
    r = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (method === 'PATCH' && r !== null) {
      const comment = state.comments.find((c) => c.id === Number(r?.[1]) && c.threadId === null);
      if (comment === undefined) return send(404, { message: 'Not Found' });
      comment.body = String(body['body'] ?? '');
      return send(200, { id: comment.id });
    }
    return send(404, { message: 'Not Found' });
  }

  function graphql(body: Record<string, unknown>, send: (s: number, p: unknown) => void) {
    const query = String(body['query'] ?? '');
    const variables = (body['variables'] ?? {}) as Record<string, unknown>;
    if (query.includes('resolveReviewThread') || query.includes('unresolveReviewThread')) {
      const thread = state.threads.find((t) => t.id === variables['threadId']);
      if (thread === undefined)
        return send(200, {
          data: null,
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }],
        });
      thread.resolved = !query.includes('unresolveReviewThread');
      return send(200, {
        data: { thread: { thread: { id: thread.id, isResolved: thread.resolved } } },
      });
    }
    if (query.includes('reviewThreads')) {
      const pull = state.pulls.get(Number(variables['number']));
      if (pull === undefined)
        return send(200, {
          data: { repository: { pullRequest: null } },
          errors: [{ type: 'NOT_FOUND', message: 'not found' }],
        });
      const all = state.threads.filter((t) => t.pull === pull.number);
      const from =
        variables['cursor'] === null || variables['cursor'] === undefined
          ? 0
          : Number(variables['cursor']);
      const size = Math.min(Number(variables['pageSize'] ?? 100), 100);
      const page = all.slice(from, from + size);
      const next = from + size;
      return send(200, {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: next < all.length, endCursor: String(next) },
                nodes: page.map((t) => ({
                  id: t.id,
                  isResolved: t.resolved,
                  isOutdated: false,
                  path: t.path,
                  line: t.line,
                  comments: {
                    nodes: state.comments
                      .filter((c) => c.threadId === t.id)
                      .map((c) => ({
                        databaseId: c.id,
                        body: c.body,
                        createdAt: c.createdAt,
                        author: { login: c.author.login, __typename: c.author.type },
                      })),
                  },
                })),
              },
            },
          },
        },
      });
    }
    return send(200, { errors: [{ message: 'unsupported query' }] });
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const api: FakeGithubApi = {
    url: `http://127.0.0.1:${port}`,
    requests: state.requests,
    pulls: state.pulls,
    files: state.files,
    checkRuns: state.checkRuns,
    roles: state.roles,
    labelEvents: state.labelEvents,
    reviews: state.reviews,
    comments: state.comments,
    threads: state.threads,
    get tokensIssued() {
      return state.tokensIssued;
    },
    set tokensIssued(value: number) {
      state.tokensIssued = value;
    },
    get tokenTtlMs() {
      return state.tokenTtlMs;
    },
    set tokenTtlMs(value: number) {
      state.tokenTtlMs = value;
    },
    addPull(over = {}) {
      const number = over.number ?? state.pulls.size + 7;
      const pull: FakePull = {
        number,
        title: 'Scope order reads by tenant',
        body: 'Fixes a leak.',
        state: 'open',
        merged: false,
        draft: false,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        headRef: 'feature',
        baseRef: 'main',
        author: { login: 'octocat', type: 'User' },
        fork: false,
        labels: [],
        diff: 'diff --git a/src/orders.ts b/src/orders.ts\n--- a/src/orders.ts\n+++ b/src/orders.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n',
        diffPaths: ['src/orders.ts'],
        ...over,
      };
      state.pulls.set(number, pull);
      return pull;
    },
    fail: (failure) => void state.failures.push({ ...failure, used: 0 }),
    delay: (rule) => void state.delays.push({ ...rule, used: 0 }),
    get held() {
      return state.held;
    },
    clear: () => {
      state.requests.length = 0;
      state.failures.length = 0;
      state.delays.length = 0;
      state.checkRuns.length = 0;
      state.reviews.length = 0;
      state.comments.length = 0;
      state.threads.length = 0;
      state.roles.clear();
      state.labelEvents.length = 0;
      state.pulls.clear();
      state.files.clear();
      state.valid.clear();
      state.tokensIssued = 0;
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return api;

  function pullJson(pull: FakePull) {
    return {
      number: pull.number,
      title: pull.title,
      body: pull.body,
      state: pull.state,
      merged: pull.merged,
      draft: pull.draft,
      user: pull.author,
      labels: pull.labels.map((name) => ({ name })),
      head: {
        sha: pull.headSha,
        ref: pull.headRef,
        repo: { full_name: pull.fork ? `fork/${repo}` : full, fork: pull.fork },
      },
      base: { sha: pull.baseSha, ref: pull.baseRef, repo: { full_name: full, fork: false } },
      changed_files: pull.diffPaths.length,
      additions: 1,
      deletions: 1,
    };
  }
}
