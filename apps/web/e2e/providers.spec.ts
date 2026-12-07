import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

// A stateful stand-in for the provider and setup APIs: the page is the real one, the server is answered here.

const USER = {
  user: { login: 'octocat', name: 'The Octocat', avatar_url: null, github_id: 1 },
  csrf: 'tok',
};
const NOW = new Date().toISOString();

interface Provider {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  allowed_origin: string;
  pinned_addresses: string[] | null;
  plain_http: boolean;
  has_key: boolean;
  status: string;
  last_verified_at: string | null;
  created_at: string;
  catalog: { fetched_at: string | null; freshness: string; last_error: string | null };
  models: { available: number; deprecated: number };
}

const SUMMARY = {
  added: 2,
  changed: 0,
  deprecated: [],
  returned: 2,
  unchanged: 0,
  affected_reviewers: [],
  recovered: false,
};
const MODELS = [
  {
    model_id: 'llama3.1:8b',
    display_name: 'llama3.1:8b',
    context_window: 128000,
    max_output: 8192,
    input_price: null,
    output_price: null,
    pricing_source: 'unknown',
    supported_endpoints: ['chat'],
    status: 'available',
  },
  {
    model_id: 'gpt-x',
    display_name: 'GPT X',
    context_window: 1_000_000,
    max_output: 32768,
    input_price: '2.5',
    output_price: '10',
    pricing_source: 'catalog',
    supported_endpoints: ['chat', 'responses'],
    status: 'deprecated',
  },
];

interface World {
  providers: Provider[];
  calls: {
    method: string;
    path: string;
    csrf: string | undefined;
    body: Record<string, unknown> | null;
  }[];
  /** The next change is refused as needing a fresh sign-in. */
  needFresh: boolean;
  /** The next verify fails with this provider code. */
  verifyFails: { status: number; code: string } | null;
  setup: { selected: boolean; verified: boolean };
}

async function install(page: Page): Promise<World> {
  const w: World = {
    providers: [],
    calls: [],
    needFresh: false,
    verifyFails: null,
    setup: { selected: false, verified: false },
  };
  const problem = (route: Route, status: number, code: string, detail = 'x') =>
    route.fulfill({
      status,
      contentType: 'application/problem+json',
      json: { type: 'about:blank', status, code, detail },
    });
  const view = (p: Provider): Provider => ({
    ...p,
    models: { available: p.last_verified_at ? 2 : 0, deprecated: 0 },
  });

  await page.route('**/api/auth/session', (route) => route.fulfill({ json: USER }));
  await page.route('**/api/auth/reauth', (route) =>
    route.fulfill({ json: { authorize_url: 'https://github.com/login/oauth/authorize?reauth=1' } }),
  );
  await page.route('https://github.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<title>GitHub</title><h1>GitHub sign-in</h1>',
    }),
  );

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
  await page.route('**/api/setup/installations', (route) =>
    route.fulfill({
      json: {
        selected: w.setup.selected
          ? { id: 7, account: 'acme', account_type: 'organization' }
          : null,
        installations: [
          {
            id: 7,
            account: 'acme',
            account_type: 'organization',
            repository_selection: 'all',
            suspended: false,
          },
        ],
        install_url: 'https://github.com/apps/jury/installations/new',
      },
    }),
  );
  await page.route('**/api/setup/installation', (route) => {
    w.calls.push({
      method: 'POST',
      path: '/api/setup/installation',
      csrf: route.request().headers()['x-csrf-token'],
      body: route.request().postDataJSON(),
    });
    w.setup.selected = true;
    return route.fulfill({
      json: { selected: { id: 7, account: 'acme', account_type: 'organization' } },
    });
  });
  await page.route('**/api/setup/webhook-test', (route) => {
    if (route.request().method() === 'POST') {
      w.calls.push({
        method: 'POST',
        path: '/api/setup/webhook-test',
        csrf: route.request().headers()['x-csrf-token'],
        body: null,
      });
      w.setup.verified = true;
      return route.fulfill({ status: 202, json: { requested: true } });
    }
    return route.fulfill({
      json: {
        webhook_url: 'https://review.example.com/api/webhooks/github',
        verified: w.setup.verified ? { delivery: 'd', event: 'ping', at: NOW } : null,
        requested_at: null,
        tls_mode: 'caddy',
        front_proof: null,
      },
    });
  });

  await page.route('**/api/v1/providers**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body =
      method === 'GET' || method === 'DELETE'
        ? null
        : (request.postDataJSON() as Record<string, unknown>);
    if (method !== 'GET')
      w.calls.push({ method, path, csrf: request.headers()['x-csrf-token'], body });
    const idMatch = /^\/api\/v1\/providers\/([^/]+)(?:\/(verify|refresh|models))?$/.exec(path);
    if (path === '/api/v1/providers') {
      if (method === 'GET') return route.fulfill({ json: { providers: w.providers.map(view) } });
      if (w.needFresh) return problem(route, 403, 'reauth_required', 'This needs a fresh sign-in.');
      const b = body as { kind: string; name: string; base_url?: string; api_key?: string };
      const p: Provider = {
        id: `p${w.providers.length + 1}`,
        name: b.name,
        kind: b.kind,
        base_url: b.base_url ?? 'https://api.openai.com/v1',
        allowed_origin: 'https://api.openai.com',
        pinned_addresses: null,
        plain_http: (b.base_url ?? '').startsWith('http:'),
        has_key: b.api_key !== undefined,
        status: 'active',
        last_verified_at: null,
        created_at: NOW,
        catalog: { fetched_at: null, freshness: 'never', last_error: null },
        models: { available: 0, deprecated: 0 },
      };
      w.providers.push(p);
      return route.fulfill({ status: 201, json: view(p) });
    }
    const provider = w.providers.find((p) => p.id === idMatch?.[1]);
    if (idMatch === null || provider === undefined)
      return problem(route, 404, 'provider_not_found', 'No such provider.');
    const action = idMatch[2];
    if (action === 'models')
      return route.fulfill({ json: { provider_id: provider.id, models: MODELS } });
    if (action === 'verify' || action === 'refresh') {
      if (w.verifyFails !== null) {
        const f = w.verifyFails;
        return problem(
          route,
          f.status,
          f.code,
          'HTTP 401 from api.openai.com with key sk-live-123',
        );
      }
      provider.last_verified_at = NOW;
      provider.catalog = { fetched_at: NOW, freshness: 'fresh', last_error: null };
      return route.fulfill({ json: { provider: view(provider), refresh: SUMMARY } });
    }
    if (method === 'GET') return route.fulfill({ json: view(provider) });
    if (
      w.needFresh &&
      (method === 'DELETE' || (body as Record<string, unknown> | null)?.['api_key'] !== undefined)
    ) {
      return problem(route, 403, 'reauth_required', 'This needs a fresh sign-in.');
    }
    if (method === 'PATCH') {
      const b = body as { status?: string; name?: string; api_key?: string };
      if (b.status !== undefined) provider.status = b.status;
      if (b.name !== undefined) provider.name = b.name;
      if (b.api_key !== undefined) provider.has_key = true;
      return route.fulfill({ json: view(provider) });
    }
    w.providers = w.providers.filter((p) => p.id !== provider.id);
    return route.fulfill({ json: { deleted: true, affected_reviewers: [] } });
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
test.afterEach(({ page }) => expect(problems.get(page)).toEqual([]));

test.describe('providers', () => {
  test('starts empty, checks the form before sending, then adds a local provider and checks it', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/providers');
    await expect(page.getByRole('heading', { name: 'No provider yet' })).toBeVisible();
    await clean(page);

    await page.getByRole('button', { name: 'Add a provider' }).click();
    const form = page.getByRole('form', { name: 'Add a provider' });
    await page.getByLabel('Kind').selectOption('local');
    await form.getByRole('button', { name: 'Add and check' }).click();
    await expect(form.getByText('Give it a name you will recognise')).toBeVisible();
    await expect(form.getByText('Enter the server’s address')).toBeVisible();
    await expect(page.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(w.calls).toEqual([]);
    await clean(page);

    await page.getByLabel('Name').fill('Ollama');
    await page.getByLabel('Address').fill('http://10.0.0.5:11434/v1');
    await form.getByRole('button', { name: 'Add and check' }).click();
    const card = page.getByTestId('provider');
    await expect(card.getByRole('heading', { name: 'Ollama' })).toBeVisible();
    await expect(card.getByText('2 models: 2 new.')).toBeVisible();
    await expect(card.getByText('plain HTTP')).toBeVisible();
    await clean(page);

    // The add and the check were both sent with the CSRF token; no key was sent, since none was typed.
    expect(w.calls.map((c) => [c.method, c.path, c.csrf])).toEqual([
      ['POST', '/api/v1/providers', 'tok'],
      ['POST', '/api/v1/providers/p1/verify', 'tok'],
    ]);
    expect(w.calls[0]?.body).toEqual({
      kind: 'local',
      name: 'Ollama',
      base_url: 'http://10.0.0.5:11434/v1',
    });
  });

  test('a key is typed into a password field, sent once, and never put back on the page', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('OpenAI');
    const key = page.getByLabel('API key');
    await expect(key).toHaveAttribute('type', 'password');
    await key.fill('sk-live-SECRET-123');
    await page.getByRole('button', { name: 'Add and check' }).click();
    await expect(page.getByTestId('provider')).toContainText('stored (hidden)');
    expect(w.calls[0]?.body).toMatchObject({ api_key: 'sk-live-SECRET-123' });
    await expect(page.locator('body')).not.toContainText('SECRET');
    expect(await page.content()).not.toContain('SECRET');
  });

  test('a change that needs a fresh sign-in says so, and offers the round trip to GitHub', async ({
    page,
  }) => {
    const w = await install(page);
    w.needFresh = true;
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('OpenAI');
    await page.getByLabel('API key').fill('sk-1');
    await page.getByRole('button', { name: 'Add and check' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Confirm it is you');
    await expect(page.locator('body')).not.toContainText('reauth_required');
    await alert.getByRole('button', { name: 'Confirm with GitHub' }).click();
    await expect(page).toHaveURL(/github\.com\/login\/oauth\/authorize\?reauth=1/);
  });

  test('says in words why a provider could not be checked, and never the code or the server’s detail', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('OpenAI');
    await page.getByLabel('API key').fill('sk-1');
    w.verifyFails = { status: 422, code: 'provider_auth_failed' };
    await page.getByRole('button', { name: 'Add and check' }).click();
    const card = page.getByTestId('provider');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Verify' }).click();
    await expect(card.getByRole('alert')).toContainText('The provider refused the key');
    await expect(page.locator('body')).not.toContainText('provider_auth_failed');
    await expect(page.locator('body')).not.toContainText('sk-live-123');
    await expect(page.locator('body')).not.toContainText('api.openai.com with key');
    await clean(page);
  });

  test('disables, enables, and removes a provider, asking before the removal', async ({ page }) => {
    const w = await install(page);
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('OpenAI');
    await page.getByLabel('API key').fill('sk-1');
    await page.getByRole('button', { name: 'Add and check' }).click();
    const card = page.getByTestId('provider');
    await card.getByRole('button', { name: 'Disable' }).click();
    await expect(card.getByRole('button', { name: 'Enable' })).toBeVisible();
    expect(w.calls.at(-1)?.body).toEqual({ status: 'disabled' });

    await card.getByRole('button', { name: 'Remove' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove OpenAI' });
    await expect(dialog).toBeVisible();
    await clean(page);
    await dialog.getByRole('button', { name: 'Keep it' }).click();
    await expect(dialog).toBeHidden();
    expect(w.providers).toHaveLength(1);
    await card.getByRole('button', { name: 'Remove' }).click();
    await page
      .getByRole('dialog', { name: 'Remove OpenAI' })
      .getByRole('button', { name: 'Remove it' })
      .click();
    await expect(page.getByRole('heading', { name: 'No provider yet' })).toBeVisible();
    expect(w.providers).toEqual([]);
  });

  test('shows a provider’s models with context, price, and "cost unknown", and replaces its key', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('Ollama');
    await page.getByLabel('Kind').selectOption('local');
    await page.getByLabel('Address').fill('http://10.0.0.5:11434/v1');
    await page.getByRole('button', { name: 'Add and check' }).click();
    await page.getByRole('link', { name: 'Ollama' }).click();
    await expect(page).toHaveURL(/\/app\/providers\/p1$/);
    const table = page.getByRole('table', { name: 'Models offered by Ollama' });
    await expect(
      table.getByRole('row', { name: /llama3\.1:8b.*128K.*8\.2K.*cost unknown.*available/ }),
    ).toBeVisible();
    await expect(
      table.getByRole('row', {
        name: /gpt-x.*1M.*\$2\.5 in · \$10 out per 1M.*from the provider.*no longer offered/,
      }),
    ).toBeVisible();
    await clean(page);

    await page.getByLabel('New API key').fill('sk-new-999');
    await page.getByRole('button', { name: 'Replace key' }).click();
    await expect(page.getByText('The key was replaced.')).toBeVisible();
    expect(w.calls.at(-1)).toMatchObject({
      method: 'PATCH',
      csrf: 'tok',
      body: { api_key: 'sk-new-999' },
    });
    await expect(page.locator('body')).not.toContainText('sk-new-999');
  });

  test('a provider that is gone is said so, with a way back', async ({ page }) => {
    await install(page);
    await page.goto('/app/providers/nope');
    await expect(page.getByRole('alert')).toContainText('That provider is gone');
    await expect(page.locator('body')).not.toContainText('provider_not_found');
  });

  test('is usable at 320 px: the form fits and the model table scrolls inside itself', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await install(page);
    await page.goto('/app/providers');
    await page.getByRole('button', { name: 'Add a provider' }).click();
    await page.getByLabel('Name').fill('Ollama');
    await page.getByLabel('Kind').selectOption('local');
    await page.getByLabel('Address').fill('http://10.0.0.5:11434/v1');
    await page.getByRole('button', { name: 'Add and check' }).click();
    await expect(page.getByTestId('provider')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await clean(page);
    await page.getByRole('link', { name: 'Ollama' }).click();
    await expect(page.getByRole('table')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await clean(page);
  });
});

test.describe('setup', () => {
  test('shows what is done and what is next, and the steps can be done from the page', async ({
    page,
  }) => {
    const w = await install(page);
    await page.goto('/app/');
    await expect(page.getByRole('region', { name: 'Setup' })).toContainText(
      'Next: choose where jury forge is installed',
    );
    await page.getByRole('link', { name: 'Open the setup checklist' }).click();
    await expect(page.getByRole('heading', { name: 'Setup', level: 1 })).toBeFocused();
    const steps = page.getByRole('list', { name: 'Setup steps' });
    await expect(steps.getByRole('listitem')).toHaveCount(4);
    await expect(steps.getByRole('listitem').first()).toContainText('Next');
    await clean(page);

    await page.getByRole('button', { name: 'Use this one for acme' }).click();
    await expect(steps.getByRole('listitem').first()).toContainText('Done');
    expect(w.calls.at(-1)).toMatchObject({
      path: '/api/setup/installation',
      csrf: 'tok',
      body: { installation_id: 7 },
    });

    await page.getByRole('button', { name: 'Send a test event' }).click();
    await expect(page.getByText('Asked. It can take a few seconds')).toBeVisible();
    await page.reload();
    await expect(steps.getByRole('listitem').nth(1)).toContainText('Done');
    await expect(page.getByText('Next: add a model provider.')).toBeVisible();
    await clean(page);
  });

  test('says the GitHub App is not installed, with the link, when GitHub lists nothing', async ({
    page,
  }) => {
    await install(page);
    await page.route('**/api/setup/installations', (route) =>
      route.fulfill({
        json: {
          selected: null,
          installations: [],
          install_url: 'https://github.com/apps/jury/installations/new',
        },
      }),
    );
    await page.goto('/app/setup');
    await expect(
      page.getByRole('heading', { name: 'The GitHub App is not installed anywhere yet' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Install it on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/apps/jury/installations/new',
    );
    await clean(page);
  });

  test('a step GitHub could not answer is "unknown", not done and not missing', async ({
    page,
  }) => {
    await install(page);
    await page.route('**/api/setup/installations', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/problem+json',
        json: { code: 'github_refused', status: 502 },
      }),
    );
    await page.goto('/app/setup');
    const first = page.getByRole('list', { name: 'Setup steps' }).getByRole('listitem').first();
    await expect(first).toContainText('Unknown');
    await expect(first).toContainText('could not be asked');
  });
});
