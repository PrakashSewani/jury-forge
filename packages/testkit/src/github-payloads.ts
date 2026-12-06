// GitHub webhook payloads, trimmed to the fields Jury Forge reads and shaped as GitHub's webhook
// reference documents them (field names, nesting, and types), for the fixture-replay tests of WP 1-23.
// Not recorded from a live delivery: no GitHub account was used. Test code only.

const INSTALLATION = {
  id: 11,
  node_id: 'MDIzOkluc3RhbGxhdGlvbjEx',
  updated_at: '2026-12-06T09:00:00Z',
};
const REPO = {
  id: 4242,
  name: 'orders',
  full_name: 'acme/orders',
  private: true,
  default_branch: 'main',
  language: 'TypeScript',
};
const SENDER = { login: 'octocat', id: 583231, type: 'User' };

export const NOW_ISO = '2026-12-06T10:00:00Z';

export function pullRequest(over: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: 'open',
    draft: false,
    merged: false,
    title: 'Scope order reads by tenant',
    updated_at: NOW_ISO,
    user: { login: 'octocat', type: 'User' },
    head: {
      sha: '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c',
      ref: 'feature',
      repo: { id: 4242, fork: false },
    },
    base: { sha: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d', ref: 'main', repo: { id: 4242 } },
    ...over,
  };
}

export function pullRequestEvent(
  action: string,
  over: {
    pr?: Record<string, unknown>;
    label?: string;
    sender?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  } = {},
) {
  return {
    action,
    number: 7,
    pull_request: pullRequest(over.pr),
    ...(over.label === undefined ? {} : { label: { id: 1, name: over.label, color: 'ededed' } }),
    repository: REPO,
    installation: INSTALLATION,
    sender: { ...SENDER, ...(over.sender ?? {}) },
    ...(over.extra ?? {}),
  };
}

export function checkRunRequestedAction(identifier: string, over: { pulls?: unknown[] } = {}) {
  return {
    action: 'requested_action',
    requested_action: { identifier },
    check_run: {
      id: 99,
      name: 'Jury Forge',
      head_sha: '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c',
      started_at: NOW_ISO,
      pull_requests: over.pulls ?? [
        {
          number: 7,
          id: 1,
          head: { sha: '9f1c2a7', repo: { id: 4242 } },
          base: { ref: 'main', repo: { id: 4242 } },
        },
      ],
    },
    repository: REPO,
    installation: INSTALLATION,
    sender: SENDER,
  };
}

export function checkSuite(action: string, pulls: unknown[] = [{ number: 7 }]) {
  return {
    action,
    check_suite: {
      id: 5,
      head_sha: '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c',
      updated_at: NOW_ISO,
      pull_requests: pulls,
    },
    repository: REPO,
    installation: INSTALLATION,
    sender: SENDER,
  };
}

export function issueComment(
  over: {
    onPullRequest?: boolean;
    association?: string;
    body?: string;
    action?: string;
    sender?: Record<string, unknown>;
    /** The pull request's author (`issue.user`). */
    prAuthor?: string;
    /** The id of the GitHub App the comment was made through. */
    viaApp?: number;
  } = {},
) {
  const onPr = over.onPullRequest ?? true;
  return {
    action: over.action ?? 'created',
    issue: {
      number: 7,
      title: 'x',
      user: { login: over.prAuthor ?? 'octocat', type: 'User' },
      ...(onPr
        ? { pull_request: { url: 'https://api.github.com/repos/acme/orders/pulls/7' } }
        : {}),
    },
    comment: {
      id: 555,
      body: over.body ?? 'Could you check the tenant filter?',
      author_association: over.association ?? 'MEMBER',
      updated_at: NOW_ISO,
      ...(over.viaApp === undefined
        ? {}
        : { performed_via_github_app: { id: over.viaApp, slug: 'x' } }),
    },
    repository: REPO,
    installation: INSTALLATION,
    sender: { ...SENDER, ...(over.sender ?? {}) },
  };
}

export function reviewComment(
  over: {
    association?: string;
    action?: string;
    inReplyTo?: number;
    body?: string;
    id?: number;
    sender?: Record<string, unknown>;
  } = {},
) {
  return {
    action: over.action ?? 'created',
    pull_request: pullRequest(),
    comment: {
      id: over.id ?? 556,
      body: over.body ?? 'This is wrong.',
      ...(over.inReplyTo === undefined ? {} : { in_reply_to_id: over.inReplyTo }),
      path: 'src/a.ts',
      line: 3,
      author_association: over.association ?? 'COLLABORATOR',
      updated_at: NOW_ISO,
    },
    repository: REPO,
    installation: INSTALLATION,
    sender: { ...SENDER, ...(over.sender ?? {}) },
  };
}

export function review(over: { body?: string | null; action?: string } = {}) {
  return {
    action: over.action ?? 'submitted',
    pull_request: pullRequest(),
    review: {
      id: 777,
      body: over.body === undefined ? 'Looks fine overall.' : over.body,
      state: 'commented',
      author_association: 'OWNER',
      submitted_at: NOW_ISO,
    },
    repository: REPO,
    installation: INSTALLATION,
    sender: SENDER,
  };
}

export function installationEvent(action: string) {
  return { action, installation: INSTALLATION, sender: SENDER };
}

export function installationRepositories(action: string) {
  return {
    action,
    installation: INSTALLATION,
    repositories_added:
      action === 'added'
        ? [{ id: 4243, name: 'billing', full_name: 'acme/billing', private: false }]
        : [],
    repositories_removed:
      action === 'removed'
        ? [{ id: 4242, name: 'orders', full_name: 'acme/orders', private: true }]
        : [],
    sender: SENDER,
  };
}

export const ping = () => ({
  zen: 'Keep it logically awesome.',
  hook_id: 1,
  hook: { type: 'App' },
});
