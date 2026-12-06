// WP 1-23: fixture replay of the event-to-intent mapping (agentic-review-sessions §3, ADR-0024). The
// payloads are shaped as GitHub documents them (testkit); the mapper is `domain`'s.
import { eventTime, intentLabel, intentOf, isStale, WEBHOOK_MAX_AGE_MS } from '@jury-forge/domain';
import { githubPayloads as p } from '@jury-forge/testkit';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const repo = { externalId: 4242, fullName: 'acme/orders', private: true, defaultBranch: 'main' };
const sender = { login: 'octocat', type: 'User', id: 583231 };
const base = {
  installationId: 11,
  repo,
  prNumber: 7,
  sender,
  prAuthor: 'octocat',
  fromFork: false,
};
const SHA = '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c';

describe('which events start a review', () => {
  it('maps the review label to a review request', () => {
    expect(
      intentOf('pull_request', p.pullRequestEvent('labeled', { label: 'jury:pr-review' })),
    ).toEqual({
      kind: 'review_requested',
      via: 'label',
      headSha: SHA,
      ...base,
    });
  });

  it('maps the Check Run action to a review request', () => {
    expect(intentOf('check_run', p.checkRunRequestedAction('review'))).toEqual({
      kind: 'review_requested',
      via: 'check_run',
      headSha: SHA,
      ...base,
      // A Check Run's pull request names no author.
      prAuthor: null,
    });
  });

  it.each([
    [
      'another label',
      'pull_request',
      p.pullRequestEvent('labeled', { label: 'bug' }),
      'ignored:other_label',
    ],
    [
      'unlabeling the review label',
      'pull_request',
      p.pullRequestEvent('unlabeled', { label: 'jury:pr-review' }),
      'ignored:pull_request_unlabeled',
    ],
    [
      'another Check Run action',
      'check_run',
      p.checkRunRequestedAction('fix'),
      'ignored:other_action',
    ],
    [
      'a Check Run action on no pull request',
      'check_run',
      p.checkRunRequestedAction('review', { pulls: [] }),
      'ignored:no_pull_request',
    ],
    [
      'a completed Check Run',
      'check_run',
      { ...p.checkRunRequestedAction('review'), action: 'completed' },
      'ignored:check_run_completed',
    ],
  ])('does not start one for %s', (_name, event, payload, label) => {
    expect(intentLabel(intentOf(event, payload))).toBe(label);
  });

  it('never starts a review from a comment, even one that says so (ADR-0024 §1)', () => {
    for (const intent of [
      intentOf('issue_comment', p.issueComment({ body: '@jury-forge please review this' })),
      intentOf('pull_request_review_comment', p.reviewComment()),
      intentOf('pull_request_review', p.review()),
    ]) {
      expect(intent.kind).toBe('reply');
      expect(intent.kind).not.toBe('review_requested');
    }
  });
});

describe('the rest of a pull request’s life', () => {
  it.each(['opened', 'reopened', 'ready_for_review'])(
    '%s asks for the Check Run, not a review',
    (action) => {
      expect(
        intentOf(
          'pull_request',
          p.pullRequestEvent(action, { pr: { draft: action === 'opened' } }),
        ),
      ).toMatchObject({
        kind: 'pr_opened',
        headSha: SHA,
        ...base,
      });
    },
  );

  it('notes a draft', () => {
    expect(
      intentOf('pull_request', p.pullRequestEvent('opened', { pr: { draft: true } })),
    ).toMatchObject({ draft: true });
  });

  it('maps a push to the pull request', () => {
    expect(intentOf('pull_request', p.pullRequestEvent('synchronize'))).toMatchObject({
      kind: 'pr_pushed',
      headSha: SHA,
    });
  });

  it('maps a close, and says whether it was a merge', () => {
    expect(intentOf('pull_request', p.pullRequestEvent('closed'))).toMatchObject({
      kind: 'pr_closed',
      merged: false,
    });
    expect(
      intentOf('pull_request', p.pullRequestEvent('closed', { pr: { merged: true } })),
    ).toMatchObject({ kind: 'pr_closed', merged: true });
  });

  it('maps a check suite request to a Check Run request', () => {
    expect(intentOf('check_suite', p.checkSuite('requested'))).toMatchObject({ kind: 'pr_opened' });
    expect(intentLabel(intentOf('check_suite', p.checkSuite('completed')))).toBe(
      'ignored:check_suite_completed',
    );
    expect(intentLabel(intentOf('check_suite', p.checkSuite('requested', [])))).toBe(
      'ignored:no_pull_request',
    );
  });

  it.each(['edited', 'assigned', 'converted_to_draft', 'review_requested', 'locked'])(
    'ignores pull_request %s',
    (action) => {
      expect(intentLabel(intentOf('pull_request', p.pullRequestEvent(action)))).toBe(
        `ignored:pull_request_${action}`,
      );
    },
  );
});

describe('replies', () => {
  it('maps a comment on a pull request and carries the author’s association', () => {
    expect(intentOf('issue_comment', p.issueComment({ association: 'NONE' }))).toMatchObject({
      kind: 'reply',
      source: 'issue_comment',
      commentId: 555,
      association: 'NONE',
      prNumber: 7,
    });
    expect(
      intentOf('pull_request_review_comment', p.reviewComment({ association: 'COLLABORATOR' })),
    ).toMatchObject({
      kind: 'reply',
      source: 'review_comment',
      commentId: 556,
      association: 'COLLABORATOR',
    });
    expect(intentOf('pull_request_review', p.review())).toMatchObject({
      kind: 'reply',
      source: 'review',
      commentId: 777,
      association: 'OWNER',
    });
  });

  it('carries the sender, so a bot can be told from a person later', () => {
    expect(
      intentOf(
        'issue_comment',
        p.issueComment({ sender: { login: 'dependabot[bot]', type: 'Bot' } }),
      ),
    ).toMatchObject({
      sender: { login: 'dependabot[bot]', type: 'Bot' },
    });
  });

  it.each([
    [
      'a comment on a plain issue',
      'issue_comment',
      p.issueComment({ onPullRequest: false }),
      'ignored:comment_on_issue',
    ],
    [
      'a deleted comment',
      'issue_comment',
      p.issueComment({ action: 'deleted' }),
      'ignored:issue_comment_deleted',
    ],
    [
      'a deleted review comment',
      'pull_request_review_comment',
      p.reviewComment({ action: 'deleted' }),
      'ignored:pull_request_review_comment_deleted',
    ],
    ['an empty review', 'pull_request_review', p.review({ body: null }), 'ignored:empty_review'],
    [
      'a dismissed review',
      'pull_request_review',
      p.review({ action: 'dismissed' }),
      'ignored:pull_request_review_dismissed',
    ],
  ])('ignores %s', (_name, event, payload, label) => {
    expect(intentLabel(intentOf(event, payload))).toBe(label);
  });
});

describe('installations and the rest', () => {
  it.each(['created', 'deleted', 'suspend', 'unsuspend'])('maps installation %s', (action) => {
    expect(intentOf('installation', p.installationEvent(action))).toEqual({
      kind: 'installation_changed',
      installationId: 11,
      action,
    });
  });
  it('ignores the installation events it has no use for', () => {
    expect(
      intentLabel(intentOf('installation', p.installationEvent('new_permissions_accepted'))),
    ).toBe('ignored:installation_new_permissions_accepted');
  });
  it('maps repositories added and removed', () => {
    expect(
      intentOf('installation_repositories', p.installationRepositories('added')),
    ).toMatchObject({
      kind: 'repositories_changed',
      installationId: 11,
      added: [{ externalId: 4243, fullName: 'acme/billing', private: false }],
      removed: [],
    });
    expect(
      intentOf('installation_repositories', p.installationRepositories('removed')),
    ).toMatchObject({ removed: [{ externalId: 4242 }] });
  });
  it('maps a ping, and ignores an event it does not know', () => {
    expect(intentOf('ping', p.ping())).toEqual({ kind: 'ping' });
    for (const event of ['push', 'star', 'workflow_run', 'repository', 'issues', '']) {
      expect(intentLabel(intentOf(event, { action: 'x' }))).toBe('ignored:unsupported_event');
    }
  });
});

describe('a payload that is not what GitHub documents', () => {
  it.each([null, 'text', 7, [], {}, { action: 'labeled' }, { pull_request: 3 }])(
    'is ignored, not an error: %j',
    (payload) => {
      for (const event of [
        'pull_request',
        'check_run',
        'check_suite',
        'issue_comment',
        'installation',
        'installation_repositories',
      ]) {
        expect(intentOf(event, payload).kind).toBe('ignored');
      }
    },
  );

  it('never throws, whatever it is given (property)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          'pull_request',
          'check_run',
          'check_suite',
          'issue_comment',
          'pull_request_review',
          'installation',
          'installation_repositories',
          'ping',
          'other',
        ),
        fc.jsonValue(),
        (event, payload) => {
          expect(() => intentOf(event, payload)).not.toThrow();
          expect(() => eventTime(event, payload)).not.toThrow();
        },
      ),
    );
  });

  it('refuses a pull request number that is not a positive integer', () => {
    for (const number of [0, -1, 1.5, '7', null]) {
      expect(
        intentOf('pull_request', {
          ...p.pullRequestEvent('opened'),
          number,
          pull_request: { ...p.pullRequest(), number },
        }).kind,
      ).toBe('ignored');
    }
  });
});

describe('the replay window', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  it('reads the time the event carries', () => {
    expect(eventTime('issue_comment', p.issueComment())?.toISOString()).toBe(
      '2026-12-06T10:00:00.000Z',
    );
    expect(eventTime('check_run', p.checkRunRequestedAction('review'))?.toISOString()).toBe(
      '2026-12-06T10:00:00.000Z',
    );
    expect(eventTime('pull_request', p.pullRequestEvent('opened'))?.toISOString()).toBe(
      '2026-12-06T10:00:00.000Z',
    );
    expect(eventTime('ping', p.ping())).toBeNull();
    expect(eventTime('pull_request', { pull_request: { updated_at: 'not a date' } })).toBeNull();
  });

  it('calls an event older than three days a replay, and nothing else', () => {
    const at = (ms: number) => new Date(now.getTime() - ms);
    expect(isStale(at(WEBHOOK_MAX_AGE_MS), now)).toBe(false);
    expect(isStale(at(WEBHOOK_MAX_AGE_MS + 1), now)).toBe(true);
    expect(isStale(at(-60_000), now)).toBe(false);
    expect(isStale(null, now)).toBe(false);
  });
});

describe('the facts the safety core reads (WP 1-26)', () => {
  const head = (repo: unknown) => ({
    sha: SHA,
    ref: 'feature',
    ...(repo === undefined ? {} : { repo }),
  });

  it('tells a fork from a branch, and says nothing when the payload does not', () => {
    const fork = (pr: Record<string, unknown>) =>
      (
        intentOf(
          'pull_request',
          p.pullRequestEvent('labeled', { label: 'jury:pr-review', pr }),
        ) as { fromFork: boolean | null }
      ).fromFork;
    expect(fork({})).toBe(false);
    expect(fork({ head: head({ id: 999, fork: true }) })).toBe(true);
    // A deleted fork leaves a null head repository: it was a fork.
    expect(fork({ head: head(null) })).toBe(true);
    expect(fork({ head: head(undefined) })).toBeNull();
    expect(fork({ base: { ref: 'main' } })).toBeNull();
    expect(fork({ head: head({ fork: true }) })).toBeNull();
  });

  it('reads a Check Run’s fork from its pull request, never from a name', () => {
    const run = p.checkRunRequestedAction('review', {
      pulls: [
        { number: 7, head: { sha: 'a', repo: { id: 1 } }, base: { ref: 'main', repo: { id: 2 } } },
      ],
    });
    expect(intentOf('check_run', run)).toMatchObject({ fromFork: true });
  });

  it('carries the sender’s id and type, and the pull request’s author', () => {
    const intent = intentOf(
      'pull_request',
      p.pullRequestEvent('labeled', {
        label: 'jury:pr-review',
        sender: { login: 'maint', id: 5, type: 'User' },
        pr: { user: { login: 'someone-else' } },
      }),
    );
    expect(intent).toMatchObject({
      sender: { login: 'maint', id: 5, type: 'User' },
      prAuthor: 'someone-else',
    });
  });

  it('reads the author of a commented pull request from the issue, and the App a comment came through', () => {
    expect(intentOf('issue_comment', p.issueComment({ prAuthor: 'contrib' }))).toMatchObject({
      kind: 'reply',
      prAuthor: 'contrib',
      fromFork: null,
      performedViaAppId: null,
    });
    expect(intentOf('issue_comment', p.issueComment({ viaApp: 9001 }))).toMatchObject({
      performedViaAppId: 9001,
    });
    expect(intentOf('pull_request_review_comment', p.reviewComment())).toMatchObject({
      performedViaAppId: null,
    });
  });

  it('a sender with no numeric id has a null id, never a guess', () => {
    const payload = p.pullRequestEvent('labeled', {
      label: 'jury:pr-review',
      sender: { id: 'not-a-number' },
    });
    expect(intentOf('pull_request', payload)).toMatchObject({ sender: { id: null } });
  });
});

describe('comments as versions (WP 1-35)', () => {
  it('carries the text, whether it is an edit, and the comment a review comment replies to', () => {
    expect(intentOf('issue_comment', p.issueComment({ body: 'First words.' }))).toMatchObject({
      kind: 'reply',
      body: 'First words.',
      edited: false,
      inReplyToId: null,
      commentId: 555,
    });
    expect(
      intentOf('issue_comment', p.issueComment({ action: 'edited', body: 'Changed words.' })),
    ).toMatchObject({ kind: 'reply', body: 'Changed words.', edited: true });
    expect(
      intentOf(
        'pull_request_review_comment',
        p.reviewComment({ action: 'edited', inReplyTo: 4001 }),
      ),
    ).toMatchObject({ kind: 'reply', edited: true, inReplyToId: 4001, body: 'This is wrong.' });
    expect(intentOf('pull_request_review_comment', p.reviewComment())).toMatchObject({
      edited: false,
      inReplyToId: null,
    });
    expect(
      intentOf('pull_request_review', p.review({ action: 'edited', body: 'Reworded.' })),
    ).toMatchObject({ kind: 'reply', edited: true, body: 'Reworded.' });
  });
  it('keeps at most the first 20,000 characters, and nothing for a body that is not text', () => {
    const long = intentOf('issue_comment', p.issueComment({ body: 'x'.repeat(50_000) })) as {
      body: string;
    };
    expect(long.body).toHaveLength(20_000);
    const payload = p.issueComment();
    (payload.comment as Record<string, unknown>)['body'] = { not: 'text' };
    expect(intentOf('issue_comment', payload)).toMatchObject({ kind: 'reply', body: null });
  });
  it('still ignores a comment deleted, and an edit of something that is not a comment on a pull request', () => {
    expect(
      intentLabel(intentOf('pull_request_review_comment', p.reviewComment({ action: 'deleted' }))),
    ).toBe('ignored:pull_request_review_comment_deleted');
    expect(
      intentLabel(
        intentOf('issue_comment', p.issueComment({ action: 'edited', onPullRequest: false })),
      ),
    ).toBe('ignored:comment_on_issue');
  });
});
