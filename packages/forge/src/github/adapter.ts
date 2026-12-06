// The GitHub implementation of the `ForgeAdapter` port (technical-approach §3.7; WP 1-24): REST for
// pull requests, contents at a commit, checks, reviews, and comments; GraphQL only for review threads,
// which REST does not expose (`isResolved`, resolve and unresolve). Octokit is given a `fetch` by the
// caller, so every request goes through the egress module and nothing here opens a socket.
//
// Reviews are published as plain `COMMENT` reviews, never approvals. A review carries our own id as a
// hidden marker, so a retry after a crash finds the review that already went out instead of posting a
// second one (WP 1-25's exit test). GitHub's own messages are never copied into an error.

import {
  type CheckRunInput,
  type FileAtCommit,
  type ForgeAdapter,
  ForgeError,
  type ForgeRepo,
  type PublishedReview,
  type PullRef,
  type PullRequestInfo,
  type ReviewInput,
  type ReviewThread,
} from '@jury-forge/contracts';
import { Octokit } from '@octokit/core';
import { forgeError, toForgeError } from './errors.ts';
import type { InstallationTokens } from './tokens.ts';

export interface GithubForgeOptions {
  fetch: typeof fetch;
  tokens: InstallationTokens;
  apiBase?: string;
  userAgent?: string;
  now?: () => number;
}

/** The text of a file is read up to this many bytes; a larger file is reported, not read. */
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const MARKER_PREFIX = '<!-- jury-forge:external:';
const MAX_PAGES = 10;

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String,$pageSize:Int!){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:$pageSize,after:$cursor){
      pageInfo{ hasNextPage endCursor }
      nodes{ id isResolved isOutdated path line
        comments(first:100){ nodes{ databaseId body createdAt author{ login __typename } } } }
    } } } }`;
const RESOLVE =
  'mutation($threadId:ID!){ thread: resolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }';
const UNRESOLVE =
  'mutation($threadId:ID!){ thread: unresolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }';

export function createGithubForge(options: GithubForgeOptions): ForgeAdapter {
  const now = options.now ?? Date.now;
  const octokit = new Octokit({
    baseUrl: options.apiBase ?? 'https://api.github.com',
    userAgent: options.userAgent ?? 'jury-forge',
    request: { fetch: options.fetch },
  });

  /** One call as an installation; a refused token is forgotten and the call tried once more. */
  async function as<T>(
    installationId: number,
    call: (authorization: string) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const token = await options.tokens.get(installationId);
      try {
        return await call(`token ${token}`);
      } catch (error) {
        const mapped = toForgeError(error, now());
        if (mapped.code === 'unauthorized' && attempt === 0) {
          options.tokens.invalidate(installationId);
          continue;
        }
        throw mapped;
      }
    }
  }

  const repoParams = (repo: ForgeRepo) => ({ owner: repo.owner, repo: repo.name });

  async function reviewComments(ref: PullRef, reviewId: number): Promise<number[]> {
    const answer = await as(ref.repo.installationId, (authorization) =>
      octokit.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments',
        {
          ...repoParams(ref.repo),
          pull_number: ref.number,
          review_id: reviewId,
          per_page: 100,
          headers: { authorization },
        },
      ),
    );
    return answer.data.map((comment) => Number(comment.id));
  }

  return {
    async getCollaboratorPermission(repo, login) {
      try {
        const { data } = await as(repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
            ...repoParams(repo),
            username: login,
            headers: { authorization },
          }),
        );
        // `role_name` keeps `maintain` and `triage`, which the older `permission` field folds into
        // `write` and `read`. A value this product does not know grants nothing.
        const role = (data as { role_name?: string }).role_name ?? data.permission;
        return (
          (['admin', 'maintain', 'write', 'triage', 'read'] as const).find((r) => r === role) ??
          'none'
        );
      } catch (error) {
        // GitHub answers 404 for a user who is not a collaborator on a private repository.
        if (error instanceof ForgeError && error.code === 'not_found') return 'none';
        throw error;
      }
    },

    async listLabeledPullRequests(repo, label) {
      const numbers: number[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data } = await as(repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/issues', {
            ...repoParams(repo),
            labels: label,
            state: 'open',
            per_page: 100,
            page,
            headers: { authorization },
          }),
        );
        // The issues list holds pull requests too; only those have a `pull_request` key.
        for (const item of data) if (item.pull_request !== undefined) numbers.push(item.number);
        if (data.length < 100) break;
      }
      return numbers;
    },

    async findLabelActor(ref, label) {
      let actor: { login: string; type: string; id: number | null } | null = null;
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data } = await as(ref.repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/events', {
            ...repoParams(ref.repo),
            issue_number: ref.number,
            per_page: 100,
            page,
            headers: { authorization },
          }),
        );
        // Events are oldest first: the last `labeled` for this label is the one that stands.
        for (const item of data) {
          const event = item as {
            event: string;
            label?: { name?: string };
            actor?: { login: string; type: string; id: number | bigint } | null;
          };
          if (event.event === 'labeled' && event.label?.name === label && event.actor != null) {
            actor = {
              login: event.actor.login,
              type: event.actor.type,
              id: event.actor.id == null ? null : Number(event.actor.id),
            };
          }
        }
        if (data.length < 100) break;
      }
      return actor;
    },

    async getPullRequest(ref) {
      const { data } = await as(ref.repo.installationId, (authorization) =>
        octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
          ...repoParams(ref.repo),
          pull_number: ref.number,
          headers: { authorization },
        }),
      );
      const info: PullRequestInfo = {
        number: data.number,
        title: data.title,
        body: data.body ?? null,
        state: data.state === 'closed' ? 'closed' : 'open',
        merged: data.merged === true,
        draft: data.draft === true,
        headSha: data.head.sha,
        baseSha: data.base.sha,
        headRef: data.head.ref,
        baseRef: data.base.ref,
        author: { login: data.user?.login ?? 'ghost', type: data.user?.type ?? 'User' },
        fromFork:
          data.head.repo?.fork === true ||
          (data.head.repo?.full_name ?? '') !== data.base.repo.full_name,
        labels: data.labels
          .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
          .filter((name) => name !== ''),
        changedFiles: data.changed_files,
        additions: data.additions,
        deletions: data.deletions,
      };
      return info;
    },

    async getDiff(ref) {
      const { data } = await as(ref.repo.installationId, (authorization) =>
        octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
          ...repoParams(ref.repo),
          pull_number: ref.number,
          headers: { authorization, accept: 'application/vnd.github.diff' },
        }),
      );
      // GitHub sends the diff as text; a content type without a charset arrives as bytes.
      if (typeof data === 'string') return data;
      if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
      throw forgeError('unavailable');
    },

    async getFile(
      repo,
      path,
      sha,
      maxBytes = DEFAULT_MAX_FILE_BYTES,
    ): Promise<FileAtCommit | null> {
      try {
        const { data } = await as(repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
            ...repoParams(repo),
            path,
            ref: sha,
            headers: { authorization },
          }),
        );
        if (Array.isArray(data) || data.type !== 'file') return null;
        const size = data.size;
        if (size > maxBytes) return { path, sha, size, content: '', truncated: true };
        const content =
          data.encoding === 'base64'
            ? Buffer.from(data.content, 'base64').toString('utf8')
            : data.content;
        return { path, sha, size, content, truncated: false };
      } catch (error) {
        if (error instanceof ForgeError && error.code === 'not_found') return null;
        throw error;
      }
    },

    async listDirectory(repo, path, sha) {
      try {
        const { data } = await as(repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
            ...repoParams(repo),
            path,
            ref: sha,
            headers: { authorization },
          }),
        );
        // A file at this path (not a directory) is no directory.
        if (!Array.isArray(data)) return null;
        return data.map((entry) => ({
          path: entry.path,
          type: entry.type === 'dir' ? ('dir' as const) : ('file' as const),
        }));
      } catch (error) {
        if (error instanceof ForgeError && error.code === 'not_found') return null;
        throw error;
      }
    },

    async createCheckRun(repo, input) {
      const { data } = await as(repo.installationId, (authorization) =>
        octokit.request('POST /repos/{owner}/{repo}/check-runs', {
          ...repoParams(repo),
          name: input.name,
          head_sha: input.headSha,
          ...checkBody(input),
          headers: { authorization },
        }),
      );
      return { id: Number(data.id) };
    },

    async findCheckRunByExternalId(repo, headSha, name, externalId) {
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data } = await as(repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
            ...repoParams(repo),
            ref: headSha,
            check_name: name,
            per_page: 100,
            page,
            headers: { authorization },
          }),
        );
        const found = data.check_runs.find((run) => run.external_id === externalId);
        if (found !== undefined) return { id: Number(found.id) };
        if (data.check_runs.length < 100) return null;
      }
      return null;
    },

    async updateCheckRun(repo, id, input) {
      await as(repo.installationId, (authorization) =>
        octokit.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
          ...repoParams(repo),
          check_run_id: id,
          ...checkBody(input),
          headers: { authorization },
        }),
      );
    },

    async createReview(ref, input: ReviewInput): Promise<PublishedReview> {
      const body =
        input.externalId === undefined
          ? input.body
          : `${input.body}\n\n${MARKER_PREFIX}${input.externalId} -->`;
      const { data } = await as(ref.repo.installationId, (authorization) =>
        octokit.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
          ...repoParams(ref.repo),
          pull_number: ref.number,
          commit_id: input.headSha,
          body,
          event: 'COMMENT',
          comments: input.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: 'RIGHT' as const,
            ...(comment.startLine === undefined
              ? {}
              : { start_line: comment.startLine, start_side: 'RIGHT' as const }),
            body: comment.body,
          })),
          headers: { authorization },
        }),
      );
      return {
        id: Number(data.id),
        url: data.html_url,
        commentIds: input.comments.length === 0 ? [] : await reviewComments(ref, Number(data.id)),
      };
    },

    async findReviewByExternalId(ref, externalId) {
      const marker = `${MARKER_PREFIX}${externalId} -->`;
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data } = await as(ref.repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            ...repoParams(ref.repo),
            pull_number: ref.number,
            per_page: 100,
            page,
            headers: { authorization },
          }),
        );
        const found = data.find((review) => (review.body ?? '').includes(marker));
        if (found !== undefined)
          return {
            id: Number(found.id),
            url: found.html_url,
            commentIds: await reviewComments(ref, Number(found.id)),
          };
        if (data.length < 100) return null;
      }
      return null;
    },

    async createIssueComment(ref, body) {
      const { data } = await as(ref.repo.installationId, (authorization) =>
        octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
          ...repoParams(ref.repo),
          issue_number: ref.number,
          body,
          headers: { authorization },
        }),
      );
      return { id: Number(data.id) };
    },

    async findIssueCommentByMarker(ref, marker, authorLogin) {
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data } = await as(ref.repo.installationId, (authorization) =>
          octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            ...repoParams(ref.repo),
            issue_number: ref.number,
            per_page: 100,
            page,
            headers: { authorization },
          }),
        );
        const found = data.find(
          (comment) =>
            (comment.body ?? '').includes(marker) &&
            comment.user?.type === 'Bot' &&
            comment.user.login.toLowerCase() === authorLogin.toLowerCase(),
        );
        if (found !== undefined) return { id: Number(found.id), body: found.body ?? '' };
        if (data.length < 100) return null;
      }
      return null;
    },

    async updateIssueComment(repo, id, body) {
      await as(repo.installationId, (authorization) =>
        octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
          ...repoParams(repo),
          comment_id: id,
          body,
          headers: { authorization },
        }),
      );
    },

    async replyToReviewComment(ref, inReplyTo, body) {
      const { data } = await as(ref.repo.installationId, (authorization) =>
        octokit.request(
          'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies',
          {
            ...repoParams(ref.repo),
            pull_number: ref.number,
            comment_id: inReplyTo,
            body,
            headers: { authorization },
          },
        ),
      );
      return { id: Number(data.id) };
    },

    async listReviewThreads(ref) {
      const threads: ReviewThread[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: ThreadsData = await graphql<ThreadsData>(
          ref.repo.installationId,
          THREADS_QUERY,
          {
            owner: ref.repo.owner,
            name: ref.repo.name,
            number: ref.number,
            cursor,
            pageSize: 100,
          },
        );
        const connection = data.repository?.pullRequest?.reviewThreads;
        if (connection === undefined) throw forgeError('not_found');
        for (const node of connection.nodes) {
          threads.push({
            id: node.id,
            isResolved: node.isResolved,
            isOutdated: node.isOutdated,
            path: node.path,
            line: node.line,
            comments: node.comments.nodes.map((comment) => ({
              id: Number(comment.databaseId),
              author: {
                login: comment.author?.login ?? 'ghost',
                type: comment.author?.__typename ?? 'User',
              },
              body: comment.body,
              createdAt: comment.createdAt,
            })),
          });
        }
        if (!connection.pageInfo.hasNextPage) return threads;
        cursor = connection.pageInfo.endCursor;
      }
      return threads;
    },

    async setThreadResolved(repo, threadId, resolved) {
      await graphql(repo.installationId, resolved ? RESOLVE : UNRESOLVE, { threadId });
    },
  };

  async function graphql<T>(
    installationId: number,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    return as(installationId, async (authorization) => {
      const { data } = await octokit.request('POST /graphql', {
        query,
        variables,
        headers: { authorization },
      });
      const body = data as { data?: T; errors?: { type?: string }[] };
      if (body.errors !== undefined && body.errors.length > 0) {
        throw forgeError(body.errors[0]?.type === 'NOT_FOUND' ? 'not_found' : 'validation');
      }
      return body.data as T;
    });
  }
}

interface ThreadsData {
  repository?: {
    pullRequest?: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: {
          id: string;
          isResolved: boolean;
          isOutdated: boolean;
          path: string | null;
          line: number | null;
          comments: {
            nodes: {
              databaseId: number;
              body: string;
              createdAt: string;
              author: { login: string; __typename: string } | null;
            }[];
          };
        }[];
      };
    } | null;
  } | null;
}

interface CheckPayload {
  details_url?: string;
  status?: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'timed_out' | 'action_required';
  external_id?: string;
  actions?: { identifier: string; label: string; description: string }[];
  output?: { title: string; summary: string; text?: string };
  completed_at?: string;
}

/** The fields of a check run that may change: only what was given (name and commit go in a create). */
function checkBody(input: Partial<CheckRunInput>): CheckPayload {
  const body: CheckPayload = {};
  if (input.status !== undefined) body.status = input.status;
  if (input.conclusion !== undefined) body.conclusion = input.conclusion;
  if (input.externalId !== undefined) body.external_id = input.externalId;
  if (input.detailsUrl !== undefined) body.details_url = input.detailsUrl;
  if (input.actions !== undefined) {
    body.actions = input.actions.map((a) => ({
      identifier: a.identifier,
      label: a.label,
      description: a.description,
    }));
  }
  if (input.title !== undefined || input.summary !== undefined || input.text !== undefined) {
    body.output = {
      title: input.title ?? '',
      summary: input.summary ?? '',
      ...(input.text === undefined ? {} : { text: input.text }),
    };
  }
  if (input.status === 'completed') body.completed_at = new Date().toISOString();
  return body;
}
