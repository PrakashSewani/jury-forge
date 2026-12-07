import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// A console error is a failure, and a content-security-policy violation is one (the app runs under a strict policy).
const problems = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const seen: string[] = [];
  problems.set(page, seen);
  page.on('console', (message) => {
    // The browser logs a failed request itself; the tests below make some fail on purpose.
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text()))
      seen.push(message.text());
  });
  page.on('pageerror', (error) => seen.push(error.message));
});
test.afterEach(({ page }) => {
  expect(problems.get(page)).toEqual([]);
});

/** The setup and provider reads the Overview makes: all empty, so the shell tests need not care. */
async function quietApi(page: Page) {
  await page.route('**/api/setup/installations', (route) =>
    route.fulfill({
      json: {
        selected: null,
        installations: [],
        install_url: 'https://github.com/apps/x/installations/new',
      },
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
  await page.route('**/api/v1/sessions**', (route) =>
    route.fulfill({ json: { sessions: [], next_cursor: null } }),
  );
}

const USER = {
  user: { login: 'octocat', name: 'The Octocat', avatar_url: null, github_id: 1 },
  csrf: 'tok',
};

async function signedIn(page: Page) {
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: USER }));
  await quietApi(page);
}
async function signedOut(page: Page) {
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      json: { code: 'not_signed_in', status: 401 },
    }),
  );
}
/** The shell has mounted: the session answered and the page rendered. */
const ready = (page: Page) => expect(page.getByRole('heading', { level: 1 })).toBeVisible();

async function clean(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}
const theme = (page: Page, value: 'dark' | 'light') =>
  page.addInitScript((v) => localStorage.setItem('jury-forge.theme', v), value);

test.describe('signed out', () => {
  test('shows the sign-in page and nothing else, and it passes the accessibility run in both themes', async ({
    page,
  }) => {
    await signedOut(page);
    await page.goto('/app/');
    await expect(page.getByRole('heading', { name: 'Jury Forge', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await clean(page);
    await page.emulateMedia({ colorScheme: 'light' });
    await theme(page, 'light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await clean(page);
  });

  test('a signed-out visitor to an inner page sees sign-in, not the page', async ({ page }) => {
    await signedOut(page);
    await page.goto('/app/providers');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Providers' })).toHaveCount(0);
  });
});

test.describe('signed in', () => {
  test('shows the shell, and every page passes the accessibility run in both themes', async ({
    page,
  }) => {
    await signedIn(page);
    for (const mode of ['dark', 'light'] as const) {
      await theme(page, mode);
      await page.goto('/app/');
      await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
      await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
      await expect(page.getByTestId('who')).toHaveText('octocat');
      await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
      await clean(page);
      for (const [name, path] of [
        ['Sessions', 'sessions'],
        ['Providers', 'providers'],
        ['Settings', 'settings'],
      ] as const) {
        await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name }).click();
        await expect(page).toHaveURL(new RegExp(`/app/${path}$`));
        await expect(page.getByRole('heading', { name, level: 1 })).toBeFocused();
        await clean(page);
      }
    }
  });

  test('has a skip link that moves to the main content', async ({ page }) => {
    await signedIn(page);
    await page.goto('/app/');
    await ready(page);
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main')).toBeFocused();
  });

  test('the command palette opens with Ctrl+K, finds a page, goes there, and passes the accessibility run', async ({
    page,
  }) => {
    await signedIn(page);
    await page.goto('/app/');
    await ready(page);
    await page.keyboard.press('Control+k');
    const box = page.getByRole('combobox', { name: 'Type a command' });
    await expect(box).toBeFocused();
    await clean(page);
    await box.fill('prov');
    await expect(page.getByRole('option')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/app\/providers$/);
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await box.fill('zzzz');
    await expect(page.getByText('No command matches.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('combobox')).toHaveCount(0);
  });

  test('switches the theme from the palette and remembers it', async ({ page }) => {
    await signedIn(page);
    await page.goto('/app/');
    await ready(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox').fill('theme');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test('is usable at 320 px: no sideways scroll, a menu that opens and closes, and clean', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await signedIn(page);
    await page.goto('/app/');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await clean(page);
    await page.getByRole('button', { name: 'Open menu' }).click();
    const nav = page.getByRole('navigation', { name: 'Primary (menu)' });
    await expect(nav).toBeVisible();
    await clean(page);
    await nav.getByRole('link', { name: 'Sessions' }).click();
    await expect(page).toHaveURL(/\/app\/sessions$/);
    await expect(nav).toBeHidden();
    // Targets are at least 44 px.
    for (const name of ['Open menu', 'Commands', 'Sign out']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    }
  });

  test('an unknown address says so, in words', async ({ page }) => {
    await signedIn(page);
    await page.goto('/app/nothing-here');
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await clean(page);
  });

  test('signing out asks the API and returns to sign-in', async ({ page }) => {
    let signedInNow = true;
    await page.route('**/api/auth/session', (route) =>
      signedInNow
        ? route.fulfill({ json: USER })
        : route.fulfill({
            status: 401,
            contentType: 'application/problem+json',
            json: { code: 'not_signed_in' },
          }),
    );
    let sent: string | null = null;
    await page.route('**/api/auth/logout', (route) => {
      sent = route.request().headers()['x-csrf-token'] ?? null;
      signedInNow = false;
      return route.fulfill({ status: 204 });
    });
    await page.goto('/app/');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    expect(sent).toBe('tok');
  });
});

test.describe('when the server fails', () => {
  test('says what happened in words, never a code, and can try again', async ({ page }) => {
    let fail = true;
    await page.route('**/api/auth/session', (route) =>
      fail
        ? route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            json: { code: 'internal_db_exploded', detail: 'pg: connection refused 10.0.0.5' },
          })
        : route.fulfill({ json: USER }),
    );
    await page.goto('/app/');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on the server');
    await expect(page.locator('body')).not.toContainText('internal_db_exploded');
    await expect(page.locator('body')).not.toContainText('10.0.0.5');
    await clean(page);
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  });

  test('an unreachable server is said so, and an unreadable answer is not a crash', async ({
    page,
  }) => {
    await page.route('**/api/auth/session', (route) => route.abort('connectionrefused'));
    await page.goto('/app/');
    await expect(page.getByRole('alert')).toContainText('Cannot reach Jury Forge');
    await page.unroute('**/api/auth/session');
    await page.route('**/api/auth/session', (route) =>
      route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' }),
    );
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alert')).toContainText('Something went wrong on the server');
  });
});
