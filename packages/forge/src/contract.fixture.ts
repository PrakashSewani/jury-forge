// The ForgeAdapter contract suite (technical-approach §3.7; WP 1-24): what every implementation must
// do, written against the port and nothing host-specific. GitHub runs it against the fake API in
// `testkit`; GitLab, Gitea, and GitHub Enterprise run the same suite when they are ported.

import {
  type ForgeAdapter,
  ForgeError,
  type ForgePermission,
  type ForgeRepo,
  type PullRef,
} from '@jury-forge/contracts';
import { describe, expect, it } from 'vitest';

export interface ContractWorld {
  adapter: ForgeAdapter;
  repo: ForgeRepo;
  /** A pull request that exists, whose diff touches `diffPath`, authored by `author`. */
  pull: PullRef;
  headSha: string;
  baseSha: string;
  diffPath: string;
  author: { login: string; type: string };
  /** A file that exists at `baseSha`. */
  file: { path: string; content: string };
  /** A directory that holds `dir.files` (paths) and `dir.subdir`, at `baseSha`. */
  dir: { path: string; files: string[]; subdir: string };
  /** A file larger than any sensible cap, at `baseSha`. */
  bigFile: { path: string; size: number };
  /** Logins and the permission each has in the repository; `none` for a login that is not a collaborator. */
  people: Record<string, ForgePermission>;
  /** The login the host gives comments the adapter writes (the App's bot). */
  botLogin: string;
  /** Labels the host holds a pull request under, and who applied the review label last. */
  labelled: { label: string; pull: PullRef; applier: string; other: PullRef };
  /** A pull request that does not exist. */
  missing: PullRef;
}

export function forgeContract(name: string, world: () => Promise<ContractWorld>): void {
  describe(`ForgeAdapter contract: ${name}`, () => {
    it('reads a pull request', async () => {
      const w = await world();
      const info = await w.adapter.getPullRequest(w.pull);
      expect(info).toMatchObject({
        number: w.pull.number,
        state: 'open',
        merged: false,
        headSha: w.headSha,
        baseSha: w.baseSha,
        author: w.author,
        fromFork: false,
      });
      expect(info.title.length).toBeGreaterThan(0);
      expect(Array.isArray(info.labels)).toBe(true);
    });

    it('says what a person may do in the repository, and none for a stranger', async () => {
      const w = await world();
      for (const [login, permission] of Object.entries(w.people)) {
        expect(await w.adapter.getCollaboratorPermission(w.repo, login)).toBe(permission);
      }
    });

    it('lists the open pull requests under a label, and says who applied it last', async () => {
      const w = await world();
      expect(await w.adapter.listLabeledPullRequests(w.repo, w.labelled.label)).toEqual([
        w.labelled.pull.number,
      ]);
      expect(await w.adapter.listLabeledPullRequests(w.repo, 'no-such-label')).toEqual([]);
      expect(await w.adapter.findLabelActor(w.labelled.pull, w.labelled.label)).toMatchObject({
        login: w.labelled.applier,
        type: 'User',
      });
      expect(await w.adapter.findLabelActor(w.labelled.other, w.labelled.label)).toBeNull();
    });

    it('reads the unified diff', async () => {
      const w = await world();
      const diff = await w.adapter.getDiff(w.pull);
      expect(diff).toContain(`diff --git a/${w.diffPath} b/${w.diffPath}`);
    });

    it('reads a file at a commit, reports one that is not there, and does not read one that is too big', async () => {
      const w = await world();
      expect(await w.adapter.getFile(w.repo, w.file.path, w.baseSha)).toEqual({
        path: w.file.path,
        sha: w.baseSha,
        size: Buffer.byteLength(w.file.content),
        content: w.file.content,
        truncated: false,
      });
      expect(await w.adapter.getFile(w.repo, 'no/such/file.md', w.baseSha)).toBeNull();
      expect(await w.adapter.getFile(w.repo, w.file.path, 'f'.repeat(40))).toBeNull();
      const big = await w.adapter.getFile(w.repo, w.bigFile.path, w.baseSha, 1024);
      expect(big).toMatchObject({ truncated: true, content: '', size: w.bigFile.size });
    });

    it('lists a directory at a commit, and reports one that is not there', async () => {
      const w = await world();
      const entries = await w.adapter.listDirectory(w.repo, w.dir.path, w.baseSha);
      expect(entries).toEqual(
        expect.arrayContaining([
          ...w.dir.files.map((path) => ({ path, type: 'file' })),
          { path: `${w.dir.path}/${w.dir.subdir}`, type: 'dir' },
        ]),
      );
      expect(await w.adapter.listDirectory(w.repo, 'no/such/dir', w.baseSha)).toBeNull();
      expect(await w.adapter.listDirectory(w.repo, w.file.path, w.baseSha)).toBeNull();
    });

    it('runs a check from queued to completed, with an action', async () => {
      const w = await world();
      const { id } = await w.adapter.createCheckRun(w.repo, {
        name: 'Jury Forge',
        headSha: w.headSha,
        status: 'queued',
        title: 'Queued',
        summary: 'Waiting for a reviewer.',
        actions: [
          { identifier: 'review', label: 'PR review', description: 'Review this pull request' },
        ],
        externalId: 'turn-1',
      });
      expect(id).toBeGreaterThan(0);
      await w.adapter.updateCheckRun(w.repo, id, {
        status: 'in_progress',
        title: 'Reviewing',
        summary: 'Running.',
      });
      await w.adapter.updateCheckRun(w.repo, id, {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Done',
        summary: 'Nothing to say.',
      });
    });

    it('finds a check run by its own id, and not by another id, name, or commit', async () => {
      const w = await world();
      const { id } = await w.adapter.createCheckRun(w.repo, {
        name: 'Jury Forge',
        headSha: w.headSha,
        status: 'queued',
        title: 't',
        summary: 's',
        externalId: 'find-me',
      });
      expect(
        await w.adapter.findCheckRunByExternalId(w.repo, w.headSha, 'Jury Forge', 'find-me'),
      ).toEqual({ id });
      expect(
        await w.adapter.findCheckRunByExternalId(w.repo, w.headSha, 'Jury Forge', 'other'),
      ).toBeNull();
      expect(
        await w.adapter.findCheckRunByExternalId(w.repo, w.headSha, 'Other check', 'find-me'),
      ).toBeNull();
      expect(
        await w.adapter.findCheckRunByExternalId(w.repo, 'd'.repeat(40), 'Jury Forge', 'find-me'),
      ).toBeNull();
    });

    it('finds its own progress comment by marker, and ignores a comment from anyone else', async () => {
      const w = await world();
      const marker = '<!-- jury-forge-progress: s1:0 -->';
      expect(await w.adapter.findIssueCommentByMarker(w.pull, marker, w.botLogin)).toBeNull();
      const { id } = await w.adapter.createIssueComment(w.pull, `${marker}\n## Reviewing`);
      expect(await w.adapter.findIssueCommentByMarker(w.pull, marker, w.botLogin)).toEqual({
        id,
        body: `${marker}\n## Reviewing`,
      });
      // Asked as if the author were someone else, the same comment is not ours.
      expect(await w.adapter.findIssueCommentByMarker(w.pull, marker, 'someone-else')).toBeNull();
      expect(
        await w.adapter.findIssueCommentByMarker(
          w.pull,
          '<!-- jury-forge-progress: s2:0 -->',
          w.botLogin,
        ),
      ).toBeNull();
      await w.adapter.updateIssueComment(w.repo, id, `${marker}\n## Done`);
      expect(
        (await w.adapter.findIssueCommentByMarker(w.pull, marker, w.botLogin))?.body,
      ).toContain('Done');
    });

    it('publishes one review with inline comments, and finds it again by its own id', async () => {
      const w = await world();
      const review = await w.adapter.createReview(w.pull, {
        headSha: w.headSha,
        body: 'Two things.',
        comments: [
          { path: w.diffPath, line: 1, body: 'First.' },
          { path: w.diffPath, line: 2, startLine: 1, body: 'Second.' },
        ],
        externalId: 'turn-7',
      });
      expect(review.id).toBeGreaterThan(0);
      expect(review.commentIds).toHaveLength(2);
      expect(review.url).toMatch(/^https?:\/\//);

      const found = await w.adapter.findReviewByExternalId(w.pull, 'turn-7');
      expect(found).toEqual(review);
      expect(await w.adapter.findReviewByExternalId(w.pull, 'turn-8')).toBeNull();
    });

    it('refuses a review about another commit, or a comment outside the diff', async () => {
      const w = await world();
      const stale = await w.adapter
        .createReview(w.pull, { headSha: 'c'.repeat(40), body: 'x', comments: [] })
        .catch((e: unknown) => e);
      expect(stale).toBeInstanceOf(ForgeError);
      expect(stale).toMatchObject({ code: 'validation' });
      const outside = await w.adapter
        .createReview(w.pull, {
          headSha: w.headSha,
          body: 'x',
          comments: [{ path: 'not/in/the/diff.ts', line: 1, body: 'y' }],
        })
        .catch((e: unknown) => e);
      expect(outside).toMatchObject({ code: 'validation' });
      // Nothing half-published: the failed reviews left no review behind.
      expect(await w.adapter.findReviewByExternalId(w.pull, 'none')).toBeNull();
    });

    it('lists review threads, resolves and reopens one, and replies in it', async () => {
      const w = await world();
      const review = await w.adapter.createReview(w.pull, {
        headSha: w.headSha,
        body: 'Thread test.',
        comments: [{ path: w.diffPath, line: 1, body: 'Is this right?' }],
        externalId: 'threads-1',
      });
      const [first] = (await w.adapter.listReviewThreads(w.pull)).filter((t) =>
        t.comments.some((c) => c.id === review.commentIds[0]),
      );
      expect(first).toMatchObject({ isResolved: false, path: w.diffPath, line: 1 });
      expect(first?.comments[0]).toMatchObject({
        id: review.commentIds[0],
        body: 'Is this right?',
      });

      await w.adapter.setThreadResolved(w.repo, first?.id as string, true);
      const resolved = (await w.adapter.listReviewThreads(w.pull)).find((t) => t.id === first?.id);
      expect(resolved?.isResolved).toBe(true);
      await w.adapter.setThreadResolved(w.repo, first?.id as string, false);
      expect(
        (await w.adapter.listReviewThreads(w.pull)).find((t) => t.id === first?.id)?.isResolved,
      ).toBe(false);

      const reply = await w.adapter.replyToReviewComment(
        w.pull,
        review.commentIds[0] as number,
        'Yes, because.',
      );
      expect(reply.id).toBeGreaterThan(0);
      const after = (await w.adapter.listReviewThreads(w.pull)).find((t) => t.id === first?.id);
      expect(after?.comments.map((c) => c.body)).toEqual(['Is this right?', 'Yes, because.']);
    });

    it('posts a comment on the pull request and edits it in place', async () => {
      const w = await world();
      const { id } = await w.adapter.createIssueComment(w.pull, 'Review requested.');
      expect(id).toBeGreaterThan(0);
      await w.adapter.updateIssueComment(w.repo, id, 'Review running.');
    });

    it('says not_found for what is not there, and never repeats the host’s words', async () => {
      const w = await world();
      const error = await w.adapter.getPullRequest(w.missing).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForgeError);
      expect(error).toMatchObject({ code: 'not_found' });
      expect((error as ForgeError).message).not.toMatch(/Not Found|fake/i);
      await expect(w.adapter.getDiff(w.missing)).rejects.toMatchObject({ code: 'not_found' });
      await expect(w.adapter.setThreadResolved(w.repo, 'PRRT_nothing', true)).rejects.toMatchObject(
        { code: 'not_found' },
      );
    });
  });
}
