import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

// The reviewer, its capability check, the dry run, and the settings, with a stateful stand-in for the API.

const USER = {
  user: { login: 'octocat', name: 'The Octocat', avatar_url: null, github_id: 1 },
  csrf: 'tok',
};
const NOW = new Date().toISOString();
const P1 = 'pm-llama';
const P2 = 'pm-qwen';
const TURN = '01927f3c-8a41-7b12-9c3d-2f6a1e5b7c90';

const MODELS = [
  {
    provider_model_id: P1,
    provider_id: 'prov1',
    provider_name: 'Ollama',
    model_id: 'llama3.1:8b',
    display_name: null,
    context_window: 128000,
    max_output: 8192,
  },
  {
    provider_model_id: P2,
    provider_id: 'prov1',
    provider_name: 'Ollama',
    model_id: 'qwen3:32b',
    display_name: 'Qwen 3',
    context_window: 32000,
    max_output: null,
  },
];

interface World {
  saved: { provider_model_id: string; instructions: string } | null;
  version: number;
  puts: { body: Record<string, unknown>; csrf: string | undefined }[];
  /** binding reason of the saved model: null means ready */
  binding: { bindable: boolean; reason: string | null };
  probes: { csrf: string | undefined; body: unknown }[];
  tries: { body: unknown; csrf: string | undefined }[];
  tryPolls: number;
  tryStatus: 'running' | 'completed' | 'failed';
  tryFail: { status: number; code: string; extra?: Record<string, unknown> } | null;
  days: number;
  settingsPuts: unknown[];
}

const problem = (route: Route, status: number, code: string, extra: Record<string, unknown> = {}) =>
  route.fulfill({
    status,
    contentType: 'application/problem+json',
    json: { type: 'about:blank', status, code, detail: 'x', ...extra },
  });

async function install(
  page: Page,
  over: { models?: typeof MODELS; saved?: World['saved'] } = {},
): Promise<World> {
  const w: World = {
    saved: over.saved ?? null,
    version: over.saved ? 1 : 0,
    puts: [],
    binding: { bindable: false, reason: 'never_probed' },
    probes: [],
    tries: [],
    tryPolls: 0,
    tryStatus: 'running',
    tryFail: null,
    days: 30,
    settingsPuts: [],
  };
  const models = over.models ?? MODELS;
  const reviewerBody = () => {
    const model =
      w.saved === null
        ? undefined
        : models.find((m) => m.provider_model_id === w.saved?.provider_model_id);
    return {
      reviewer:
        w.saved === null
          ? null
          : {
              id: 'r1',
              slug: 'correctness',
              name: 'Correctness',
              status: 'active',
              versions: w.version,
              version: {
                number: w.version,
                instructions: w.saved.instructions === '' ? null : w.saved.instructions,
                created_at: NOW,
                created_by: 'octocat',
                model:
                  model === undefined
                    ? null
                    : {
                        provider_model_id: model.provider_model_id,
                        provider_id: model.provider_id,
                        provider_name: model.provider_name,
                        model_id: model.model_id,
                        display_name: model.display_name,
                        context_window: model.context_window,
                        status: 'available',
                      },
              },
            },
      models,
      limits: { max_instructions: 4000 },
    };
  };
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
  await page.route('**/api/v1/sessions**', (route) =>
    route.fulfill({ json: { sessions: [], next_cursor: null } }),
  );

  await page.route('**/api/v1/reviewer', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: reviewerBody() });
    const body = route.request().postDataJSON() as {
      provider_model_id: string;
      instructions: string;
    };
    w.puts.push({ body, csrf: route.request().headers()['x-csrf-token'] });
    if (!models.some((m) => m.provider_model_id === body.provider_model_id))
      return problem(route, 404, 'model_not_found');
    const changed =
      w.saved === null ||
      w.saved.provider_model_id !== body.provider_model_id ||
      w.saved.instructions !== body.instructions;
    if (changed) w.version += 1;
    w.saved = { provider_model_id: body.provider_model_id, instructions: body.instructions };
    return route.fulfill({ status: changed ? 201 : 200, json: { changed } });
  });
  await page.route('**/api/v1/providers/*/models/*/probes', (route) =>
    route.fulfill({
      json: {
        binding: {
          chat: {
            bindable: w.binding.bindable,
            reason: w.binding.reason,
            probe_id: null,
            mode: null,
            probeable: true,
          },
        },
        probes: [],
      },
    }),
  );
  await page.route('**/api/v1/providers/*/models/*/probe', (route) => {
    w.probes.push({
      csrf: route.request().headers()['x-csrf-token'],
      body: route.request().postDataJSON(),
    });
    w.binding = { bindable: true, reason: null };
    return route.fulfill({ status: 202, json: { started: true } });
  });

  await page.route('**/api/v1/reviewer/try', (route) => {
    w.tries.push({
      body: route.request().postDataJSON(),
      csrf: route.request().headers()['x-csrf-token'],
    });
    if (w.tryFail !== null)
      return problem(route, w.tryFail.status, w.tryFail.code, w.tryFail.extra);
    return route.fulfill({ status: 202, json: { turn_id: TURN, session_id: 'sess1' } });
  });
  await page.route(`**/api/v1/reviewer/try/${TURN}`, (route) => {
    w.tryPolls += 1;
    const done = w.tryStatus !== 'running' || w.tryPolls >= 2;
    const status = done ? (w.tryStatus === 'running' ? 'completed' : w.tryStatus) : 'running';
    return route.fulfill({
      json: {
        turn_id: TURN,
        session_id: 'sess1',
        status,
        stop_reason: status === 'failed' ? 'some_new_reason' : null,
        repo: 'acme/orders',
        pr_number: 7,
        head_sha: 'abc',
        tokens: 900,
        summary: status === 'completed' ? 'Two things worth a look.' : null,
        coverage_line: status === 'completed' ? 'Reviewed 2 of 3 files.' : null,
        clean_wording: 'no_issues_in_reviewed_files',
        findings:
          status === 'completed'
            ? [
                {
                  path: 'src/a.ts',
                  line: 3,
                  severity: 'high',
                  category: 'correctness',
                  title: '<img src=x onerror="window.__pwned=1"> Tenant check',
                  body: 'tenantId may be undefined.',
                  evidence: 'const rows = all(tenantId);',
                  confidence: 0.8,
                },
              ]
            : [],
        suppressed:
          status === 'completed'
            ? [{ path: 'src/b.ts', line: 1, title: 'Old', reason: 'dismissed' }]
            : [],
        counts: { proposed: 3, grounded: 1, suppressed: 1, dropped: 1, merged: 0 },
      },
    });
  });

  await page.route('**/api/v1/settings', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        json: {
          artefact_days: w.days,
          version: w.days === 30 ? null : 1,
          updated_at: NOW,
          updated_by: w.days === 30 ? null : 'octocat',
          limits: { min_artefact_days: 1, max_artefact_days: 365 },
        },
      });
    }
    const body = route.request().postDataJSON() as { artefact_days: number };
    w.settingsPuts.push({ body, csrf: route.request().headers()['x-csrf-token'] });
    const changed = body.artefact_days !== w.days;
    w.days = body.artefact_days;
    return route.fulfill({
      status: changed ? 201 : 200,
      json: {
        changed,
        settings: {
          artefact_days: w.days,
          version: 1,
          updated_at: NOW,
          updated_by: 'octocat',
          limits: { min_artefact_days: 1, max_artefact_days: 365 },
        },
      },
    });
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
  expect(
    await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned),
  ).toBeUndefined();
});

test.describe('the reviewer', () => {
  test('with no model in any catalog, says where one comes from', async ({ page }) => {
    await install(page, { models: [] });
    await page.goto('/app/reviewer');
    await expect(page.getByRole('heading', { name: 'No model to choose yet' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add and verify a provider' })).toHaveAttribute(
      'href',
      '/app/providers',
    );
    await clean(page);
  });

  test('sets the reviewer up: a model from the catalog, instructions, saved as version 1, with the CSRF token', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Reviewer settings' });
    // Models are grouped by provider and are the only choices; there is no field to type one.
    await expect(form.getByLabel('Model').locator('optgroup[label="Ollama"] option')).toHaveCount(
      2,
    );
    await expect(page.getByRole('textbox', { name: /model/i })).toHaveCount(0);
    await clean(page);

    await form.getByRole('button', { name: 'Set up the reviewer' }).click();
    await expect(form.getByText('Choose a model.')).toBeVisible();
    await expect(page.getByLabel('Model')).toHaveAttribute('aria-invalid', 'true');
    expect(w.puts).toEqual([]);

    await page.getByLabel('Model').selectOption({ label: 'llama3.1:8b · 128K context' });
    await page.getByLabel('Instructions (optional)').fill('  Prefer small functions.  ');
    await expect(form.getByText('23 of 4000 characters')).toBeVisible();
    await form.getByRole('button', { name: 'Set up the reviewer' }).click();
    await expect(form.getByText('Saved as a new version.')).toBeVisible();
    expect(w.puts).toEqual([
      { body: { provider_model_id: P1, instructions: 'Prefer small functions.' }, csrf: 'tok' },
    ]);
    await expect(page.getByTestId('version')).toContainText('Version 1 of 1, saved by octocat');
    await clean(page);
  });

  test('a change is a new version, and saving what is already saved is not offered', async ({
    page,
  }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: 'one' } });
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Reviewer settings' });
    await expect(page.getByLabel('Model')).toHaveValue(P1);
    await expect(form.getByRole('button', { name: 'Save as a new version' })).toBeDisabled();
    await page.getByLabel('Model').selectOption(P2);
    await expect(form.getByRole('button', { name: 'Save as a new version' })).toBeEnabled();
    await form.getByRole('button', { name: 'Save as a new version' }).click();
    await expect(page.getByTestId('version')).toContainText('Version 2 of 2');
    expect(w.puts).toHaveLength(1);
    await expect(form.getByRole('button', { name: 'Save as a new version' })).toBeDisabled();
  });

  test('refuses instructions over the limit before asking', async ({ page }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    await page.goto('/app/reviewer');
    await page.getByLabel('Instructions (optional)').fill('x'.repeat(4001));
    await expect(page.getByText('Keep it under 4000 characters.')).toBeVisible();
    await page.getByRole('button', { name: 'Save as a new version' }).click();
    expect(w.puts).toEqual([]);
    await clean(page);
  });

  test('shows whether the saved model is ready, and runs its capability check', async ({
    page,
  }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    await page.goto('/app/reviewer');
    await expect(page.getByTestId('readiness')).toHaveText('Not checked yet.');
    await expect(page.locator('body')).not.toContainText('never_probed');
    await expect(page.getByText('No code from your repositories is sent.')).toBeVisible();
    await clean(page);
    await page.getByRole('button', { name: 'Run the check' }).click();
    await expect(page.getByTestId('readiness')).toHaveText('Ready: its capability check passed.');
    expect(w.probes).toEqual([{ csrf: 'tok', body: { confirm: true } }]);
    await expect(page.getByRole('button', { name: 'Run the check' })).toHaveCount(0);
  });
});

test.describe('try on a pull request', () => {
  test('is offered only once the reviewer has a model', async ({ page }) => {
    await install(page);
    await page.goto('/app/reviewer');
    await expect(page.getByRole('heading', { name: 'Try on a pull request' })).toHaveCount(0);
  });

  test('checks the form, runs, shows what it would post as text, and says nothing was posted', async ({
    page,
  }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Try on a pull request' });
    await form.getByRole('button', { name: 'Try it' }).click();
    await expect(form.getByText('Write it as owner/name')).toBeVisible();
    await expect(form.getByText('Enter the pull request’s number')).toBeVisible();
    expect(w.tries).toEqual([]);

    await form.getByLabel('Repository').fill('acme/orders');
    await form.getByLabel('Pull request number').fill('7');
    await form.getByRole('button', { name: 'Try it' }).click();
    const result = page.getByTestId('try-result');
    await expect(result.getByText('The reviewer is reading the pull request')).toBeVisible();
    await expect(page.getByTestId('try-summary')).toHaveText('Two things worth a look.');
    await expect(result).toContainText('Reviewed 2 of 3 files.');
    await expect(result).toContainText(
      'It would post 1 finding. 1 held back because they were already dismissed here.',
    );
    expect(w.tries).toEqual([{ body: { repo: 'acme/orders', pr: 7 }, csrf: 'tok' }]);
    // The finding's words are text; nothing ran, and nothing says it was posted.
    await expect(result.getByRole('list', { name: 'What it would post' })).toContainText(
      '<img src=x onerror="window.__pwned=1"> Tenant check',
    );
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expect(result).toContainText('Nothing was posted.');
    await expect(
      result.getByRole('link', { name: 'See this pull request’s session' }),
    ).toHaveAttribute('href', '/app/sessions/sess1');
    await clean(page);
  });

  test('says in words why a dry run could not start, never the router’s codes', async ({
    page,
  }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    w.tryFail = {
      status: 409,
      code: 'reviewer_not_ready',
      extra: {
        fallback: 'none_runnable',
        reviewers: [{ slug: 'correctness', decision: 'skip', reason: 'probe_missing' }],
      },
    };
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Try on a pull request' });
    await form.getByLabel('Repository').fill('acme/orders');
    await form.getByLabel('Pull request number').fill('7');
    await form.getByRole('button', { name: 'Try it' }).click();
    await expect(page.getByRole('alert')).toContainText(
      'correctness: its model has not passed the capability check',
    );
    await expect(page.locator('body')).not.toContainText('probe_missing');
    await expect(page.locator('body')).not.toContainText('none_runnable');
    await clean(page);
  });

  test('says an unknown repository in words', async ({ page }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    w.tryFail = { status: 404, code: 'repository_not_found' };
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Try on a pull request' });
    await form.getByLabel('Repository').fill('acme/elsewhere');
    await form.getByLabel('Pull request number').fill('7');
    await form.getByRole('button', { name: 'Try it' }).click();
    await expect(page.getByRole('alert')).toContainText('Not found');
    await expect(page.locator('body')).not.toContainText('repository_not_found');
  });

  test('a dry run that failed says so in general words, never its code, and that nothing was posted', async ({
    page,
  }) => {
    const w = await install(page, { saved: { provider_model_id: P1, instructions: '' } });
    w.tryStatus = 'failed';
    await page.goto('/app/reviewer');
    const form = page.getByRole('form', { name: 'Try on a pull request' });
    await form.getByLabel('Repository').fill('acme/orders');
    await form.getByLabel('Pull request number').fill('7');
    await form.getByRole('button', { name: 'Try it' }).click();
    await expect(page.getByRole('alert')).toContainText('The dry run did not finish.');
    await expect(page.getByRole('alert')).toContainText('Nothing was posted.');
    await expect(page.locator('body')).not.toContainText('some_new_reason');
  });
});

test.describe('settings', () => {
  test('shows retention and the fixed limits, and is axe-clean', async ({ page }) => {
    await install(page);
    await page.goto('/app/settings');
    await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
    await expect(page.getByLabel('Keep raw data for (days)')).toHaveValue('30');
    await expect(page.getByText('Now: 30 days (the default)')).toBeVisible();
    await expect(page.getByRole('list').filter({ hasText: 'at most 6 times' })).toBeVisible();
    await clean(page);
  });

  test('checks the number before asking, saves with the CSRF token, and says when nothing changed', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/settings');
    const field = page.getByLabel('Keep raw data for (days)');
    for (const bad of ['', '0', '366', '1.5', 'soon']) {
      await field.fill(bad);
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(field, bad).toHaveAttribute('aria-invalid', 'true');
    }
    expect(w.settingsPuts).toEqual([]);
    await field.fill('7');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    expect(w.settingsPuts).toEqual([{ body: { artefact_days: 7 }, csrf: 'tok' }]);
    await expect(page.getByText('Now: 7 days, set by octocat')).toBeVisible();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Nothing changed.')).toBeVisible();
    await clean(page);
  });

  test('is usable at 320 px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await install(page, { saved: { provider_model_id: P1, instructions: 'x' } });
    for (const path of ['/app/settings', '/app/reviewer']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await clean(page);
    }
  });
});

test.describe('setup', () => {
  test('the checklist asks for the reviewer’s model once a provider is verified', async ({
    page,
  }) => {
    await install(page);
    await page.route('**/api/v1/providers', (route) =>
      route.fulfill({
        json: {
          providers: [
            {
              id: 'prov1',
              name: 'Ollama',
              kind: 'local',
              base_url: 'http://x',
              allowed_origin: 'http://x',
              pinned_addresses: null,
              plain_http: true,
              has_key: false,
              status: 'active',
              last_verified_at: NOW,
              created_at: NOW,
              catalog: { fetched_at: NOW, freshness: 'fresh', last_error: null },
              models: { available: 2, deprecated: 0 },
            },
          ],
        },
      }),
    );
    await page.goto('/app/setup');
    const steps = page.getByRole('list', { name: 'Setup steps' }).getByRole('listitem');
    await expect(steps).toHaveCount(4);
    await expect(steps.nth(2)).toContainText('Done');
    await expect(steps.nth(3)).toContainText('Choose the reviewer’s model');
    await expect(steps.nth(3)).toContainText('Next');
    await expect(page.getByRole('link', { name: 'Open Reviewer' })).toHaveAttribute(
      'href',
      '/app/reviewer',
    );
    await clean(page);
  });
});
