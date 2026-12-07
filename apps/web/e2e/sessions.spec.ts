import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

const USER = {
  user: { login: 'octocat', name: 'The Octocat', avatar_url: null, github_id: 1 },
  csrf: 'tok',
};
const AT = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const A = '01927f3c-8a41-7b12-9c3d-2f6a1e5b7c90';
const B = '01927f3c-8a41-7b12-9c3d-2f6a1e5b7c91';

const listItem = (id: string, pr: number, over: Record<string, unknown> = {}) => ({
  id,
  repo: 'acme/orders',
  pr_number: pr,
  pr_url: `https://github.com/acme/orders/pull/${pr}`,
  state: 'active',
  generation: 0,
  needs_human_reason: null,
  created_at: AT(90),
  activity_at: AT(5),
  latest_turn: {
    id: 't1',
    status: 'completed',
    stop_reason: null,
    trigger: 'label',
    intent: 'review',
  },
  findings: { total: 2, standing: 2, critical: 1 },
  ...over,
});

const EVIL = '<img src=x onerror="window.__pwned=1"> Tenant check';

function detail() {
  return {
    session: {
      id: A,
      repo: 'acme/orders',
      pr_number: 7,
      pr_url: 'https://github.com/acme/orders/pull/7',
      state: 'active',
      generation: 1,
      head_sha: '9f1c2a7d3e4b',
      needs_human_reason: null,
      created_at: AT(90),
      last_turn_at: AT(5),
    },
    turns: [
      {
        id: 't1',
        generation: 0,
        trigger: 'label',
        intent: 'review',
        actor_login: 'writer',
        status: 'completed',
        stop_reason: null,
        created_at: AT(60),
        started_at: AT(60),
        finished_at: new Date(Date.now() - 60 * 60_000 + 4200).toISOString(),
        tokens: 12800,
        cost_micros: 0,
        route: [
          { slug: 'correctness', decision: 'run', reason: null },
          { slug: 'security', decision: 'skip', reason: 'no_model' },
        ],
        steps: [
          { step: 'fetch', ms: 120, tokens: 0 },
          { step: 'juror', ms: 3900, tokens: 12800 },
        ],
        coverage: [
          { path: 'src/a.ts', state: 'reviewed', reason: null },
          { path: 'dist/bundle.js', state: 'skipped', reason: 'generated' },
        ],
      },
      {
        id: 't2',
        generation: 0,
        trigger: 'label',
        intent: 'review',
        actor_login: 'writer',
        status: 'superseded',
        stop_reason: 'generation_moved',
        created_at: AT(30),
        started_at: null,
        finished_at: null,
        tokens: 0,
        cost_micros: 0,
        route: [],
        steps: [],
        coverage: null,
      },
      {
        id: 't3',
        generation: 1,
        trigger: 'reply',
        intent: 'reply',
        actor_login: 'maintainer',
        status: 'failed',
        stop_reason: 'some_brand_new_reason',
        created_at: AT(10),
        started_at: AT(10),
        finished_at: AT(9),
        tokens: 900,
        cost_micros: 2500,
        route: [],
        steps: [],
        coverage: null,
      },
    ],
    findings: [
      {
        id: 'f1',
        turn_id: 't1',
        reviewer: 'Correctness',
        severity: 'high',
        category: 'correctness',
        file: 'src/a.ts',
        line: 3,
        status: 'open',
        confidence: 0.82,
        title: EVIL,
        body: 'tenantId may be undefined here.',
        evidence: 'const rows = all(tenantId);',
        comment_url: 'https://github.com/acme/orders/pull/7#discussion_r555',
        created_at: AT(60),
        feedback: [
          { id: 'x', verdict: 'helpful', reason: null, login: 'maintainer', created_at: AT(20) },
        ],
      },
      {
        id: 'f2',
        turn_id: 't1',
        reviewer: 'Correctness',
        severity: 'critical',
        category: 'security',
        file: 'src/b.ts',
        line: 9,
        status: 'dismissed',
        confidence: null,
        title: 'Raw SQL',
        body: null,
        evidence: null,
        comment_url: null,
        created_at: AT(60),
        feedback: [],
      },
    ],
    messages: [
      {
        id: 'm1',
        thread_id: 'th',
        role: 'user',
        author: 'maintainer',
        comment_url: 'https://github.com/acme/orders/pull/7#discussion_r9001',
        body: 'But the caller always passes it.\n<script>window.__pwned=1</script>',
        versions: 2,
        created_at: AT(15),
      },
      {
        id: 'm2',
        thread_id: 'th',
        role: 'agent',
        author: 'jury-forge[bot]',
        comment_url: null,
        body: 'You are right; I withdraw this.',
        versions: 1,
        created_at: AT(12),
      },
    ],
  };
}

interface World {
  verdicts: { path: string; csrf: string | undefined; body: unknown }[];
  detailCalls: number;
  listCalls: string[];
  mine: string | null;
}

async function install(page: Page, over: { list?: 'empty' | 'paged' } = {}): Promise<World> {
  const w: World = { verdicts: [], detailCalls: 0, listCalls: [], mine: null };
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: USER }));
  await page.route('**/api/setup/installations', (route) =>
    route.fulfill({
      json: { selected: null, installations: [], install_url: 'https://github.com/x' },
    }),
  );
  await page.route('**/api/setup/webhook-test', (route) =>
    route.fulfill({
      json: {
        webhook_url: null,
        verified: null,
        requested_at: null,
        tls_mode: 'caddy',
        front_proof: null,
      },
    }),
  );
  await page.route('**/api/v1/providers', (route) => route.fulfill({ json: { providers: [] } }));
  await page.route('**/api/v1/reviewer', (route) =>
    route.fulfill({ json: { reviewer: null, models: [], limits: { max_instructions: 4000 } } }),
  );
  await page.route('**/api/v1/settings', (route) =>
    route.fulfill({
      json: {
        artefact_days: 30,
        version: null,
        updated_at: null,
        updated_by: null,
        limits: { min_artefact_days: 1, max_artefact_days: 365 },
      },
    }),
  );
  await page.route('**/api/v1/sessions?**', (route) => handleList(route));
  await page.route('**/api/v1/sessions', (route) => handleList(route));
  const handleList = (route: import('@playwright/test').Route) => {
    const url = new URL(route.request().url());
    w.listCalls.push(url.search);
    if (over.list === 'empty' || url.searchParams.get('state') === 'archived')
      return route.fulfill({ json: { sessions: [], next_cursor: null } });
    if (url.searchParams.get('cursor') === 'c1')
      return route.fulfill({
        json: {
          sessions: [
            listItem(B, 8, {
              state: 'waiting_for_user',
              needs_human_reason: 'thread_budget',
              findings: { total: 0, standing: 0, critical: 0 },
              latest_turn: null,
            }),
          ],
          next_cursor: null,
        },
      });
    return route.fulfill({ json: { sessions: [listItem(A, 7)], next_cursor: 'c1' } });
  };
  await page.route(`**/api/v1/sessions/${A}`, (route) => {
    w.detailCalls += 1;
    const d = detail();
    const first = d.findings[0];
    if (w.mine !== null && first !== undefined) {
      (first.feedback as unknown[]).push({
        id: 'me',
        verdict: w.mine,
        reason: null,
        login: 'octocat',
        created_at: AT(0),
      });
    }
    return route.fulfill({ json: d });
  });
  await page.route('**/api/v1/sessions/missing-one', (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/problem+json',
      json: { code: 'session_not_found', status: 404 },
    }),
  );
  await page.route('**/api/v1/findings/*/feedback', (route) => {
    const body = route.request().postDataJSON() as { verdict: string };
    w.verdicts.push({
      path: new URL(route.request().url()).pathname,
      csrf: route.request().headers()['x-csrf-token'],
      body,
    });
    w.mine = body.verdict;
    return route.fulfill({ status: 201, json: { changed: true } });
  });
  return w;
}

async function clean(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

const problems = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const seen: string[] = [];
  problems.set(page, seen);
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) seen.push(m.text());
  });
  page.on('pageerror', (e) => seen.push(e.message));
});
test.afterEach(async ({ page }) => {
  expect(problems.get(page)).toEqual([]);
  // Nothing a model or a person wrote ran as script, in any test.
  expect(
    await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned),
  ).toBeUndefined();
});

test.describe('the inbox', () => {
  test('lists sessions with their state, review, findings, and a GitHub link, pages on request, and is axe-clean', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/sessions');
    const rows = page.getByTestId('session');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('acme/orders #7');
    await expect(rows.first()).toContainText('Active · Completed');
    await expect(rows.first()).toContainText('2 of 2 findings still stand, 1 critical.');
    await expect(rows.first().getByRole('link', { name: 'View on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/acme/orders/pull/7',
    );
    await clean(page);

    await page.getByRole('button', { name: 'Show more' }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText('Waiting for a person · no review yet');
    await expect(rows.nth(1)).toContainText('A person is needed here.');
    await expect(page.locator('body')).not.toContainText('thread_budget');
    await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
    expect(w.listCalls.some((q) => q.includes('cursor=c1'))).toBe(true);
    await clean(page);
  });

  test('filters by state and checks a repository name before asking', async ({ page }) => {
    const w = await install(page);
    await page.goto('/app/sessions');
    await expect(page.getByTestId('session')).toHaveCount(1);
    await page.getByLabel('State').selectOption('archived');
    await page.getByRole('button', { name: 'Filter' }).click();
    await expect(page.getByRole('heading', { name: 'No session matches' })).toBeVisible();
    expect(w.listCalls.at(-1)).toContain('state=archived');

    const before = w.listCalls.length;
    await page.getByLabel('Repository').fill('not a repo');
    await page.getByRole('button', { name: 'Filter' }).click();
    await expect(page.getByText('Write it as owner/name')).toBeVisible();
    await expect(page.getByLabel('Repository')).toHaveAttribute('aria-invalid', 'true');
    expect(w.listCalls.length).toBe(before);
    await clean(page);
  });

  test('says there is nothing yet, and how to start', async ({ page }) => {
    await install(page, { list: 'empty' });
    await page.goto('/app/sessions');
    await expect(page.getByRole('heading', { name: 'No session yet' })).toBeVisible();
    await expect(page.locator('body')).toContainText('Add the review label');
    await clean(page);
  });

  test('is usable at 320 px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await install(page);
    await page.goto('/app/sessions');
    await expect(page.getByTestId('session')).toHaveCount(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await clean(page);
  });
});

test.describe('a session', () => {
  test('shows the review, its coverage and cost, the findings, and the conversation, in order', async ({
    page,
  }) => {
    await install(page);
    await page.goto(`/app/sessions/${A}`);
    await expect(page.getByRole('heading', { name: 'acme/orders #7', level: 1 })).toBeVisible();
    await expect(page.getByText('generation 1 · head 9f1c2a7')).toBeVisible();
    const turns = page.getByTestId('turn');
    await expect(turns).toHaveCount(3);

    const first = turns.nth(0);
    await expect(first).toContainText('Review requested with the label by writer');
    await expect(first.getByTestId('phase')).toContainText('Completed in 4 s');
    await expect(first.getByRole('list', { name: 'Reviewers' })).toContainText('correctness: ran');
    await expect(first.getByRole('list', { name: 'Reviewers' })).toContainText(
      'security: skipped (no model)',
    );
    await expect(first).toContainText('1 file reviewed, 1 not fully reviewed:');
    await expect(first.getByRole('list', { name: 'Files not fully reviewed' })).toContainText(
      'dist/bundle.js: not reviewed (generated)',
    );
    await expect(first.getByTestId('cost')).toHaveText('12.8K tokens · cost not calculated');

    await expect(turns.nth(1).getByTestId('phase')).toContainText('Cancelled: a newer commit');
    await expect(turns.nth(1)).toContainText('Stopped: a newer commit was pushed');
    // A stop reason the page does not know is said in general words, never as its code.
    await expect(turns.nth(2).getByTestId('phase')).toContainText('Failed');
    await expect(turns.nth(2)).toContainText('stopped for a reason this page does not know yet');
    await expect(page.locator('body')).not.toContainText('some_brand_new_reason');
    await expect(page.locator('body')).not.toContainText('generation_moved');

    const messages = page.getByTestId('message');
    await expect(messages).toHaveCount(2);
    await expect(messages.nth(0)).toContainText('maintainer wrote');
    await expect(messages.nth(0)).toContainText('edited (2 versions)');
    await expect(messages.nth(1)).toContainText('Jury Forge wrote');
    await clean(page);
  });

  test('shows a finding’s and a person’s words as text, never as markup that runs', async ({
    page,
  }) => {
    await install(page);
    await page.goto(`/app/sessions/${A}`);
    const finding = page.getByTestId('finding').first();
    await expect(finding).toContainText('<img src=x onerror="window.__pwned=1"> Tenant check');
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expect(page.getByTestId('message').first()).toContainText(
      '<script>window.__pwned=1</script>',
    );
    await expect(page.locator('script:not([src])')).toHaveCount(0);
    await expect(finding.getByRole('link', { name: /src\/a\.ts:3 on GitHub/ })).toHaveAttribute(
      'href',
      'https://github.com/acme/orders/pull/7#discussion_r555',
    );
    await finding.getByText('Evidence from the diff').click();
    await expect(finding).toContainText('const rows = all(tenantId);');
  });

  test('puts standing findings first, and a person’s one-click verdict is sent with the CSRF token and shown', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto(`/app/sessions/${A}`);
    const findings = page.getByTestId('finding');
    await expect(findings.nth(0)).toContainText('Tenant check');
    await expect(findings.nth(0)).toContainText('Open');
    await expect(findings.nth(1)).toContainText('Raw SQL');
    await expect(findings.nth(1)).toContainText('Dismissed');
    await expect(findings.nth(0)).toContainText('Marked helpful by maintainer.');

    const group = findings.nth(0).getByRole('group', { name: /Your verdict on/ });
    await expect(group.getByRole('button', { pressed: true })).toHaveCount(0);
    await group.getByRole('button', { name: 'Wrong' }).click();
    await expect(group.getByRole('button', { name: 'Wrong' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(w.verdicts).toEqual([
      { path: '/api/v1/findings/f1/feedback', csrf: 'tok', body: { verdict: 'wrong' } },
    ]);
    await clean(page);
  });

  test('is axe-clean in the light theme too', async ({ page }) => {
    await install(page);
    await page.addInitScript(() => localStorage.setItem('jury-forge.theme', 'light'));
    await page.goto(`/app/sessions/${A}`);
    await expect(page.getByTestId('turn').first()).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await clean(page);
  });

  test('is usable at 320 px: nothing scrolls sideways and the verdict buttons are 44 px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await install(page);
    await page.goto(`/app/sessions/${A}`);
    await expect(page.getByTestId('turn').first()).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    const box = await page
      .getByTestId('finding')
      .first()
      .getByRole('button', { name: 'Wrong' })
      .boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await clean(page);
  });

  test('a session that is gone is said so, with a way back', async ({ page }) => {
    await install(page);
    await page.goto('/app/sessions/missing-one');
    await expect(page.getByRole('alert')).toContainText('Not found');
    await expect(page.locator('body')).not.toContainText('session_not_found');
    await page.getByRole('link', { name: '← All sessions' }).click();
    await expect(page.getByRole('heading', { name: 'Sessions', level: 1 })).toBeVisible();
  });
});
