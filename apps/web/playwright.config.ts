import { defineConfig } from '@playwright/test';

// The smoke and accessibility run (WP 1-40). It serves the built SPA with the app's own static handler (and so its
// content security policy) and answers the API
// itself in each test (page.route), so it needs no database and no network.
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: 0,
  reporter: process.env['CI'] ? 'line' : 'list',
  use: { baseURL: 'http://127.0.0.1:4173', trace: 'off' },
  webServer: {
    command: 'node ../server/src/serve-web.ts 4173',
    url: 'http://127.0.0.1:4173/app/',
    reuseExistingServer: !process.env['CI'],
    timeout: 60_000,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
