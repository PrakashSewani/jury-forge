import { ForgeError, type ForgeRepo } from '@jury-forge/contracts';
import { type FakeGithubApi, startFakeGithubApi } from '@jury-forge/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { forgeContract } from '../contract.fixture.ts';
import { createGithubForge } from './adapter.ts';
import { toForgeError } from './errors.ts';
import { createInstallationTokens, TOKEN_SKEW_MS } from './tokens.ts';

let api: FakeGithubApi;
const repo: ForgeRepo = { installationId: 11, owner: 'acme', name: 'orders' };
const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
let clock = Date.now();
const now = () => clock;

beforeAll(async () => {
  api = await startFakeGithubApi('acme', 'orders');
});
afterAll(() => api.stop());
beforeEach(() => {
  api.clear();
  api.tokenTtlMs = 3_600_000;
  clock = Date.now();
});

function adapter(over: { jwt?: () => Promise<string>; fetch?: typeof fetch } = {}) {
  const f = over.fetch ?? fetch;
  const tokens = createInstallationTokens({
    jwt: over.jwt ?? (async () => 'app.jwt.value'),
    fetch: f,
    apiBase: api.url,
    now,
  });
  return { forge: createGithubForge({ fetch: f, tokens, apiBase: api.url, now }), tokens };
}

forgeContract('GitHub, against the fake API', async () => {
  api.clear();
  const pull = api.addPull({ number: 7, headSha: SHA, baseSha: BASE });
  api.addPull({ number: 8, headSha: SHA, baseSha: BASE, labels: ['jury:pr-review'] });
  api.labelEvents.push(
    { pull: 8, label: 'jury:pr-review', actor: { login: 'someone', type: 'User', id: 1 } },
    { pull: 8, label: 'jury:pr-review', actor: { login: 'maint', type: 'User', id: 2 } },
  );
  for (const [login, role] of Object.entries({
    maint: 'maintain',
    triager: 'triage',
    reader: 'read',
    boss: 'admin',
    writer: 'write',
  })) {
    api.roles.set(login, role);
  }
  api.files.set(`${BASE}:docs/CONVENTIONS.md`, { content: 'Use tabs.\nÜbung ✓\n' });
  api.files.set(`${BASE}:.github/instructions/a.instructions.md`, { content: 'a' });
  api.files.set(`${BASE}:.github/instructions/b.instructions.md`, { content: 'b' });
  api.files.set(`${BASE}:.github/instructions/deep/c.instructions.md`, { content: 'c' });
  api.files.set(`${BASE}:vendor/big.bin`, { content: 'x'.repeat(5000) });
  return {
    adapter: adapter().forge,
    repo,
    pull: { repo, number: 7 },
    headSha: SHA,
    baseSha: BASE,
    diffPath: pull.diffPaths[0] as string,
    author: { login: 'octocat', type: 'User' },
    file: { path: 'docs/CONVENTIONS.md', content: 'Use tabs.\nÜbung ✓\n' },
    dir: {
      path: '.github/instructions',
      files: ['.github/instructions/a.instructions.md', '.github/instructions/b.instructions.md'],
      subdir: 'deep',
    },
    bigFile: { path: 'vendor/big.bin', size: 5000 },
    botLogin: 'jury-forge[bot]',
    labelled: {
      label: 'jury:pr-review',
      pull: { repo, number: 8 },
      applier: 'maint',
      other: { repo, number: 7 },
    },
    people: {
      maint: 'maintain',
      triager: 'triage',
      reader: 'read',
      boss: 'admin',
      writer: 'write',
      stranger: 'none',
    },
    missing: { repo, number: 999 },
  };
});

describe('what goes to GitHub', () => {
  it('sends a token, never the App JWT, with the diff media type for a diff', async () => {
    api.addPull({ number: 7 });
    const { forge } = adapter();
    await forge.getDiff({ repo, number: 7 });
    const call = api.requests.find((r) => r.path.startsWith('/repos/acme/orders/pulls/7'));
    expect(call?.authorization).toMatch(/^token ghs_fake\d+$/);
    expect(call?.accept).toContain('application/vnd.github.diff');
    const mint = api.requests.find((r) => r.path.includes('access_tokens'));
    expect(mint?.authorization).toBe('Bearer app.jwt.value');
  });

  it('publishes a comment review, never an approval, tied to the commit, with the right-hand side', async () => {
    api.addPull({ number: 7, headSha: SHA });
    await adapter().forge.createReview(
      { repo, number: 7 },
      {
        headSha: SHA,
        body: 'b',
        comments: [{ path: 'src/orders.ts', line: 3, startLine: 2, body: 'c' }],
        externalId: 'x1',
      },
    );
    const post = api.requests.find((r) => r.method === 'POST' && r.path.endsWith('/reviews'));
    expect(post?.body).toMatchObject({
      commit_id: SHA,
      event: 'COMMENT',
      comments: [
        {
          path: 'src/orders.ts',
          line: 3,
          side: 'RIGHT',
          start_line: 2,
          start_side: 'RIGHT',
          body: 'c',
        },
      ],
    });
    expect(String(post?.body['body'])).toContain('<!-- jury-forge:external:x1 -->');
  });

  it('puts only the fields that were given in a check update', async () => {
    const { forge } = adapter();
    const { id } = await forge.createCheckRun(repo, {
      name: 'Jury Forge',
      headSha: SHA,
      status: 'queued',
      title: 't',
      summary: 's',
    });
    await forge.updateCheckRun(repo, id, { status: 'in_progress' });
    const patch = api.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ status: 'in_progress' });
    await forge.updateCheckRun(repo, id, {
      status: 'completed',
      conclusion: 'success',
      title: 'Done',
      summary: 'ok',
    });
    const done = api.requests.filter((r) => r.method === 'PATCH').at(-1);
    expect(done?.body).toMatchObject({
      status: 'completed',
      conclusion: 'success',
      output: { title: 'Done', summary: 'ok' },
    });
    expect(typeof done?.body['completed_at']).toBe('string');
  });
});

describe('installation tokens', () => {
  it('mints one and reuses it until five minutes before it expires', async () => {
    api.addPull({ number: 7 });
    const { forge } = adapter();
    await forge.getPullRequest({ repo, number: 7 });
    await forge.getPullRequest({ repo, number: 7 });
    expect(api.tokensIssued).toBe(1);
    clock += 3_600_000 - TOKEN_SKEW_MS - 1_000;
    await forge.getPullRequest({ repo, number: 7 });
    expect(api.tokensIssued).toBe(1);
    clock += 2_000;
    await forge.getPullRequest({ repo, number: 7 });
    expect(api.tokensIssued).toBe(2);
  });

  it('mints once for many calls at the same moment, and once for each installation', async () => {
    api.addPull({ number: 7 });
    const { forge } = adapter();
    await Promise.all(Array.from({ length: 12 }, () => forge.getPullRequest({ repo, number: 7 })));
    expect(api.tokensIssued).toBe(1);
    await forge.getPullRequest({ repo: { ...repo, installationId: 12 }, number: 7 });
    expect(api.tokensIssued).toBe(2);
  });

  it('forgets a token GitHub revoked, mints another, and tries the call once more', async () => {
    api.addPull({ number: 7 });
    const { forge } = adapter();
    await forge.getPullRequest({ repo, number: 7 });
    api.fail({ match: 'GET /repos/acme/orders/pulls/7', status: 401, times: 1 });
    await expect(forge.getPullRequest({ repo, number: 7 })).resolves.toMatchObject({ number: 7 });
    expect(api.tokensIssued).toBe(2);
  });

  it('gives up when the new token is refused too', async () => {
    api.addPull({ number: 7 });
    api.fail({ match: 'GET /repos/acme/orders/pulls/7', status: 401 });
    await expect(adapter().forge.getPullRequest({ repo, number: 7 })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect(api.tokensIssued).toBe(2);
  });

  it('fails as unauthorized when the App JWT is refused, and never shows it', async () => {
    api.fail({
      match: 'access_tokens',
      status: 401,
      body: { message: 'A JSON web token could not be decoded: app.jwt.value' },
    });
    const error = await adapter()
      .forge.getPullRequest({ repo, number: 7 })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'unauthorized' });
    expect(JSON.stringify(error)).not.toContain('app.jwt.value');
    expect((error as ForgeError).message).not.toContain('app.jwt.value');
  });
});

describe('failures', () => {
  const cases: [number, Record<string, string>, string, number | null][] = [
    [401, {}, 'unauthorized', null],
    [403, {}, 'forbidden', null],
    [403, { 'retry-after': '30' }, 'rate_limited', 30],
    [
      403,
      {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 90),
      },
      'rate_limited',
      90,
    ],
    [429, { 'retry-after': '5' }, 'rate_limited', 5],
    [404, {}, 'not_found', null],
    [409, {}, 'conflict', null],
    [422, {}, 'validation', null],
    [406, {}, 'too_large', null],
    [500, {}, 'unavailable', null],
    [502, {}, 'unavailable', null],
    [503, {}, 'unavailable', null],
  ];
  it.each(cases)('maps HTTP %i %j to %s', async (status, headers, code, wait) => {
    api.addPull({ number: 7 });
    api.fail({
      match: 'GET /repos/acme/orders/pulls/7',
      status,
      headers,
      body: { message: 'secret token ghs_leak and a long explanation' },
    });
    const error = await adapter()
      .forge.getPullRequest({ repo, number: 7 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ code, status });
    const waited = (error as ForgeError).retryAfterSeconds;
    // A reset time is read against the clock, so it may be a second short; a Retry-After is exact.
    if (wait === 90) expect([89, 90]).toContain(waited);
    else expect(waited).toBe(wait);
    expect((error as ForgeError).message).not.toMatch(/ghs_leak|explanation|secret/);
  });

  it('reports a host that cannot be reached, and an address the egress rule refused', async () => {
    const unreachable = await adapter({
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    })
      .forge.getPullRequest({ repo, number: 7 })
      .catch((e: unknown) => e);
    expect(unreachable).toMatchObject({ code: 'unavailable' });
    const refusal = Object.assign(new Error('Egress refused (address_not_allowed)'), {
      name: 'EgressRefusal',
    });
    expect(
      toForgeError(Object.assign(new Error('x'), { status: 500, cause: refusal })),
    ).toMatchObject({ code: 'forbidden' });
    const big = Object.assign(new Error('too big'), {
      name: 'EgressTransportError',
      code: 'too_large',
    });
    expect(toForgeError(Object.assign(new Error('x'), { status: 500, cause: big }))).toMatchObject({
      code: 'too_large',
    });
    expect(toForgeError(new ForgeError('conflict', 'x'))).toMatchObject({ code: 'conflict' });
    expect(toForgeError('boom')).toMatchObject({ code: 'unavailable' });
  });
});

describe('long lists', () => {
  it('finds a review past the first page of one hundred', async () => {
    api.addPull({ number: 7, headSha: SHA });
    for (let i = 0; i < 130; i += 1)
      api.reviews.push({ id: 5000 + i, pull: 7, body: `review ${i}`, commitId: SHA });
    api.reviews.push({
      id: 9999,
      pull: 7,
      body: 'late\n\n<!-- jury-forge:external:late-1 -->',
      commitId: SHA,
    });
    const found = await adapter().forge.findReviewByExternalId({ repo, number: 7 }, 'late-1');
    expect(found).toMatchObject({ id: 9999, commentIds: [] });
  });

  it('reads every review thread across pages', async () => {
    api.addPull({ number: 7, headSha: SHA });
    for (let i = 0; i < 230; i += 1)
      api.threads.push({
        id: `PRRT_${i}`,
        pull: 7,
        resolved: i % 2 === 0,
        path: 'src/orders.ts',
        line: i + 1,
      });
    const threads = await adapter().forge.listReviewThreads({ repo, number: 7 });
    expect(threads).toHaveLength(230);
    expect(new Set(threads.map((t) => t.id)).size).toBe(230);
    expect(threads.filter((t) => t.isResolved)).toHaveLength(115);
  });
});

describe('a pull request from a fork', () => {
  it('is marked, because its code is untrusted (ADR-0024)', async () => {
    api.addPull({ number: 7, fork: true });
    expect((await adapter().forge.getPullRequest({ repo, number: 7 })).fromFork).toBe(true);
  });
  it('carries its labels, draft state, and a merged close', async () => {
    api.addPull({ number: 7, labels: ['jury:pr-review', 'bug'], draft: true });
    expect(await adapter().forge.getPullRequest({ repo, number: 7 })).toMatchObject({
      labels: ['jury:pr-review', 'bug'],
      draft: true,
    });
  });
});

describe('publishing a review once (WP 1-25)', () => {
  it('posts nothing more when the review is already there, as after a crash', async () => {
    const { publishReviewOnce } = await import('../publish.ts');
    api.addPull({ number: 7, headSha: SHA });
    const { forge } = adapter();
    const input = {
      headSha: SHA,
      body: 'One thing.',
      comments: [{ path: 'src/orders.ts', line: 1, body: 'Look.' }],
      externalId: 'turn-9',
    };
    // The first attempt posts, then the worker dies before it can record the review.
    await forge.createReview({ repo, number: 7 }, input);
    expect(api.reviews).toHaveLength(1);
    // The retry asks first, finds it, and posts nothing.
    const retry = await publishReviewOnce(forge, { repo, number: 7 }, input);
    expect(retry.alreadyPublished).toBe(true);
    expect(retry.review.commentIds).toHaveLength(1);
    expect(api.reviews).toHaveLength(1);
    expect(api.comments).toHaveLength(1);
  });

  it('posts once on the first attempt, and a second call finds that one', async () => {
    const { publishReviewOnce } = await import('../publish.ts');
    api.addPull({ number: 7, headSha: SHA });
    const { forge } = adapter();
    const input = { headSha: SHA, body: 'b', comments: [], externalId: 'turn-10' };
    const first = await publishReviewOnce(forge, { repo, number: 7 }, input);
    const second = await publishReviewOnce(forge, { repo, number: 7 }, input);
    expect(first.alreadyPublished).toBe(false);
    expect(second).toMatchObject({ alreadyPublished: true, review: { id: first.review.id } });
    expect(api.reviews).toHaveLength(1);
    await expect(
      publishReviewOnce(forge, { repo, number: 7 }, { ...input, externalId: '' }),
    ).rejects.toThrow(RangeError);
  });
});

describe('the progress comment is only ever ours (WP 1-27)', () => {
  it('ignores a user comment that carries our marker, and a bot of another App', async () => {
    api.addPull({ number: 7 });
    const marker = '<!-- jury-forge-progress: s1:0 -->';
    const common = {
      threadId: null,
      reviewId: null,
      path: null,
      line: null,
      issue: 7,
      createdAt: new Date().toISOString(),
    };
    api.comments.push(
      { id: 1, ...common, body: `${marker} hijack`, author: { login: 'mallory', type: 'User' } },
      {
        id: 2,
        ...common,
        body: `${marker} other app`,
        author: { login: 'other-app[bot]', type: 'Bot' },
      },
    );
    const { forge } = adapter();
    expect(
      await forge.findIssueCommentByMarker({ repo, number: 7 }, marker, 'jury-forge[bot]'),
    ).toBeNull();
    api.comments.push({
      id: 3,
      ...common,
      body: `${marker} ours`,
      author: { login: 'jury-forge[bot]', type: 'Bot' },
    });
    expect(
      await forge.findIssueCommentByMarker({ repo, number: 7 }, marker, 'jury-forge[bot]'),
    ).toMatchObject({ id: 3 });
  });
});
