import { type ForgeAdapter, ForgeError, type WriteGate } from '@jury-forge/contracts';
import { describe, expect, it } from 'vitest';
import { createPacedForge } from './paced.ts';

const repo = { installationId: 1, owner: 'acme', name: 'orders' };
const ref = { repo, number: 7 };

function gate(waits: number[] = [0]) {
  const calls: string[] = [];
  const g: WriteGate = {
    reserve: async () => {
      calls.push('reserve');
      return waits.length > 1 ? (waits.shift() as number) : (waits[0] as number);
    },
    limited: async (s) => {
      calls.push(`limited:${s}`);
      return (s ?? 60) * 2;
    },
    succeeded: async () => void calls.push('succeeded'),
  };
  return { g, calls };
}

function adapter(over: Partial<Record<keyof ForgeAdapter, () => Promise<unknown>>> = {}) {
  const log: string[] = [];
  const make = (name: keyof ForgeAdapter, value: unknown) => async () => {
    log.push(name);
    return over[name] === undefined ? value : over[name]();
  };
  const a = {
    getCollaboratorPermission: make('getCollaboratorPermission', 'write'),
    listLabeledPullRequests: make('listLabeledPullRequests', []),
    findLabelActor: make('findLabelActor', null),
    getPullRequest: make('getPullRequest', {}),
    getDiff: make('getDiff', ''),
    getFile: make('getFile', null),
    listDirectory: make('listDirectory', null),
    findReviewByExternalId: make('findReviewByExternalId', null),
    listReviewThreads: make('listReviewThreads', []),
    findCheckRunByExternalId: make('findCheckRunByExternalId', null),
    findIssueCommentByMarker: make('findIssueCommentByMarker', null),
    createCheckRun: make('createCheckRun', { id: 1 }),
    updateCheckRun: make('updateCheckRun', undefined),
    createReview: make('createReview', { id: 1, url: 'u', commentIds: [] }),
    createIssueComment: make('createIssueComment', { id: 1 }),
    updateIssueComment: make('updateIssueComment', undefined),
    replyToReviewComment: make('replyToReviewComment', { id: 1 }),
    setThreadResolved: make('setThreadResolved', undefined),
  } as unknown as ForgeAdapter;
  return { a, log };
}

describe('createPacedForge', () => {
  it('lets reads through without touching the gate', async () => {
    const { g, calls } = gate();
    const { a, log } = adapter();
    const forge = createPacedForge(a, g);
    await forge.getPullRequest(ref);
    await forge.getDiff(ref);
    await forge.getFile(repo, 'a', 'b');
    await forge.listDirectory(repo, 'd', 'b');
    await forge.findReviewByExternalId(ref, 'x');
    await forge.listReviewThreads(ref);
    await forge.getCollaboratorPermission(repo, 'octocat');
    await forge.findCheckRunByExternalId(repo, 's', 'n', 'x');
    await forge.findIssueCommentByMarker(ref, 'm', 'bot');
    await forge.listLabeledPullRequests(repo, 'jury:pr-review');
    await forge.findLabelActor(ref, 'jury:pr-review');
    expect(log).toHaveLength(11);
    expect(calls).toEqual([]);
  });

  it('takes a slot before every mutation, waits for it, and reports the success', async () => {
    const slept: number[] = [];
    const { g, calls } = gate([0, 700]);
    const { a } = adapter();
    const forge = createPacedForge(a, g, { sleep: async (ms) => void slept.push(ms) });
    await forge.createCheckRun(repo, {
      name: 'n',
      headSha: 's',
      status: 'queued',
      title: 't',
      summary: 's',
    });
    await forge.createReview(ref, { headSha: 's', body: 'b', comments: [] });
    await forge.updateCheckRun(repo, 1, { status: 'completed' });
    await forge.createIssueComment(ref, 'x');
    await forge.updateIssueComment(repo, 1, 'x');
    await forge.replyToReviewComment(ref, 1, 'x');
    await forge.setThreadResolved(repo, 't', true);
    expect(calls.filter((c) => c === 'reserve')).toHaveLength(7);
    expect(calls.filter((c) => c === 'succeeded')).toHaveLength(7);
    expect(slept).toEqual([700, 700, 700, 700, 700, 700]);
  });

  it('does not reserve a slot for a mutation it never makes when the wait is too long', async () => {
    const { g, calls } = gate([60_000]);
    const { a, log } = adapter();
    const forge = createPacedForge(a, g, { maxInlineWaitMs: 15_000 });
    const error = await forge
      .createReview(ref, { headSha: 's', body: 'b', comments: [] })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 60 });
    expect(log).toEqual([]);
    expect(calls).toEqual(['reserve']);
  });

  it('tells the gate about a limit and fails with the gate’s hold-off, not GitHub’s', async () => {
    const { g, calls } = gate();
    const { a } = adapter({
      createReview: async () => {
        throw new ForgeError('rate_limited', 'x', { status: 403, retryAfterSeconds: 30 });
      },
    });
    const error = await createPacedForge(a, g)
      .createReview(ref, { headSha: 's', body: 'b', comments: [] })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'rate_limited', status: 403, retryAfterSeconds: 60 });
    expect(calls).toEqual(['reserve', 'limited:30']);
  });

  it('leaves other failures alone and does not end a run of limits on a failure', async () => {
    const { g, calls } = gate();
    const { a } = adapter({
      createIssueComment: async () => {
        throw new ForgeError('validation', 'x', { status: 422 });
      },
    });
    await expect(createPacedForge(a, g).createIssueComment(ref, 'x')).rejects.toMatchObject({
      code: 'validation',
    });
    expect(calls).toEqual(['reserve']);
  });

  it('stops waiting when the job is aborted', async () => {
    const controller = new AbortController();
    const { g } = gate([5_000]);
    const { a, log } = adapter();
    const forge = createPacedForge(a, g, { signal: controller.signal });
    const pending = forge.createIssueComment(ref, 'x').catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 20);
    expect(await pending).toBeInstanceOf(Error);
    expect(log).toEqual([]);
  });
});
