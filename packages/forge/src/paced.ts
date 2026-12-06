// The write queue's pacing around a `ForgeAdapter` (ADR-0024 section 7; WP 1-25). Every mutation
// takes a slot from the installation's gate first, so across all workers an installation sees at most
// one a second; reads pass straight through. When GitHub limits the installation, the gate holds writes
// off (the `Retry-After` it sent, else a minute, longer on a repeat) and the call fails as
// `rate_limited` with the seconds to wait, so the job is put back instead of sleeping in a worker.

import { type ForgeAdapter, ForgeError, type WriteGate } from '@jury-forge/contracts';

export interface PacedOptions {
  /** Waits; the abort signal ends it early. Defaults to a timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A wait longer than this is not slept in a worker: the call fails as `rate_limited`. Default 15 s. */
  maxInlineWaitMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_MAX_INLINE_WAIT_MS = 15_000;

function timer(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new Error('aborted'));
    const handle = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(handle);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createPacedForge(
  inner: ForgeAdapter,
  gate: WriteGate,
  options: PacedOptions = {},
): ForgeAdapter {
  const sleep = options.sleep ?? timer;
  const maxInline = options.maxInlineWaitMs ?? DEFAULT_MAX_INLINE_WAIT_MS;

  async function write<T>(call: () => Promise<T>): Promise<T> {
    const wait = await gate.reserve();
    if (wait > maxInline) {
      throw new ForgeError('rate_limited', 'Writes to this installation are held back for now.', {
        retryAfterSeconds: Math.ceil(wait / 1000),
      });
    }
    if (wait > 0) await sleep(wait, options.signal);
    try {
      const result = await call();
      await gate.succeeded();
      return result;
    } catch (error) {
      if (error instanceof ForgeError && error.code === 'rate_limited') {
        const seconds = await gate.limited(error.retryAfterSeconds);
        throw new ForgeError('rate_limited', error.message, {
          status: error.status,
          retryAfterSeconds: seconds,
        });
      }
      throw error;
    }
  }

  return {
    getCollaboratorPermission: (repo, login) => inner.getCollaboratorPermission(repo, login),
    listLabeledPullRequests: (repo, label) => inner.listLabeledPullRequests(repo, label),
    findLabelActor: (ref, label) => inner.findLabelActor(ref, label),
    getPullRequest: (ref) => inner.getPullRequest(ref),
    getDiff: (ref) => inner.getDiff(ref),
    getFile: (repo, path, sha, maxBytes) => inner.getFile(repo, path, sha, maxBytes),
    listDirectory: (repo, path, sha) => inner.listDirectory(repo, path, sha),
    findReviewByExternalId: (ref, externalId) => inner.findReviewByExternalId(ref, externalId),
    listReviewThreads: (ref) => inner.listReviewThreads(ref),
    findCheckRunByExternalId: (repo, headSha, name, externalId) =>
      inner.findCheckRunByExternalId(repo, headSha, name, externalId),
    findIssueCommentByMarker: (ref, marker, authorLogin) =>
      inner.findIssueCommentByMarker(ref, marker, authorLogin),
    createCheckRun: (repo, input) => write(() => inner.createCheckRun(repo, input)),
    updateCheckRun: (repo, id, input) => write(() => inner.updateCheckRun(repo, id, input)),
    createReview: (ref, input) => write(() => inner.createReview(ref, input)),
    createIssueComment: (ref, body) => write(() => inner.createIssueComment(ref, body)),
    updateIssueComment: (repo, id, body) => write(() => inner.updateIssueComment(repo, id, body)),
    replyToReviewComment: (ref, inReplyTo, body) =>
      write(() => inner.replyToReviewComment(ref, inReplyTo, body)),
    setThreadResolved: (repo, threadId, resolved) =>
      write(() => inner.setThreadResolved(repo, threadId, resolved)),
  };
}
