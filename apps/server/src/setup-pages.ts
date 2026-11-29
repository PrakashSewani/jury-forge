// Minimal HTML for the steps that need a browser: the manifest flow (WP 1-16a) and the claim and
// sign-in (WP 1-16b) are form posts and redirects through GitHub. No JavaScript, no external
// resources, and a strict CSP. The real setup UI is WP 1-41; these pages keep the flow usable until
// then and stay a fallback.

import type { ManifestHandoff } from './github-app-step.ts';

export const PAGE_HEADERS = {
  'content-security-policy':
    "default-src 'none'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const;

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Jury Forge setup</title></head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>
`;
}

export function setupHomePage(): string {
  return page(
    'Jury Forge setup',
    `<p>Paste the setup token from the app log (or from <code>jury-forge setup token</code>) into
each form. The token is sent in the form body only.</p>
<h2>1. Public origin</h2>
<form method="post" action="/setup/api/origin">
<p><label for="o-token">Setup token</label><br><input id="o-token" name="token" type="password" autocomplete="off" required></p>
<p><label for="o-origin">Origin, https://&lt;host&gt;</label><br><input id="o-origin" name="origin" type="url" placeholder="https://jury.example.com"></p>
<p><input id="o-front" name="tls_front" type="checkbox" value="true"> <label for="o-front">I terminate TLS in front of Jury Forge</label></p>
<p><button type="submit">Save the origin</button></p>
</form>
<h2>2. GitHub App</h2>
<form method="post" action="/setup/api/github/manifest">
<p><label for="g-token">Setup token</label><br><input id="g-token" name="token" type="password" autocomplete="off" required></p>
<p><label for="g-owner">Organization that owns the App (leave empty for your account)</label><br><input id="g-owner" name="owner" type="text" maxlength="39"></p>
<p><button type="submit">Continue to GitHub</button></p>
</form>
<h2>3. Sign in and claim</h2>
<p>Install the App first. Then sign in with the GitHub account that will own this instance. GitHub
sends you to the public origin to confirm.</p>
<form method="post" action="/setup/api/claim">
<p><label for="c-token">Setup token</label><br><input id="c-token" name="token" type="password" autocomplete="off" required></p>
<p><button type="submit">Sign in with GitHub</button></p>
</form>
<p>Progress: <a href="/setup/api/state">setup state</a>.</p>`,
  );
}

export function manifestHandoffPage(handoff: ManifestHandoff): string {
  return page(
    'Create the GitHub App',
    `<p>GitHub will show the App it is about to create: name <strong>${escapeHtml(handoff.manifest.name)}</strong>,
webhook <code>${escapeHtml(handoff.manifest.hook_attributes.url)}</code>. This link works once, until
${escapeHtml(handoff.expires_at)}.</p>
<form method="post" action="${escapeHtml(handoff.post_url)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(handoff.manifest))}">
<p><button type="submit">Create the App on GitHub</button></p>
</form>`,
  );
}

export function appCreatedPage(created: {
  app: { slug: string; html_url: string };
  install_url: string;
}): string {
  return page(
    'GitHub App created',
    `<p>The App <a href="${escapeHtml(created.app.html_url)}">${escapeHtml(created.app.slug)}</a> is stored, with
its credentials encrypted.</p>
<p>Next: <a href="${escapeHtml(created.install_url)}">install it</a> on the account or organization
whose repositories Jury Forge should review. Then sign in as the owner (next step of setup).</p>`,
  );
}

export function problemPage(status: number, code: string, detail: string): string {
  return page(
    'Setup could not continue',
    `<p>${escapeHtml(detail)}</p>
<p>Code: <code>${escapeHtml(code)}</code> (HTTP ${status}). <a href="/setup">Back to setup</a>.</p>`,
  );
}

/** The claim's confirmation (Stage 3 step 2): nothing is written until the operator confirms. */
export function claimConfirmPage(input: {
  login: string;
  name: string | null;
  installations: string[];
  csrf: string;
}): string {
  const who = input.name === null ? `@${input.login}` : `${input.name} (@${input.login})`;
  return page(
    'Confirm the owner',
    `<p><strong>${escapeHtml(who)}</strong> will become the owner of this Jury Forge instance.</p>
<p>The App is installed on: ${input.installations.map((account) => `<code>${escapeHtml(account)}</code>`).join(', ')}.</p>
<p>The owner is the only account that can sign in during the MVP. Ownership transfer is a
separate admin action later.</p>
<form method="post" action="/api/auth/github/claim">
<input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
<p><button type="submit">Become the owner</button></p>
</form>`,
  );
}

/** `GET /` until the dashboard (WP 1-41): who is signed in, and sign-in or sign-out. */
export function homePage(input: { login: string; csrf: string } | null): string {
  if (input === null) {
    return page(
      'Jury Forge',
      `<p>You are not signed in.</p>
<p><a href="/api/auth/github">Sign in with GitHub</a></p>`,
    );
  }
  return page(
    'Jury Forge',
    `<p>Signed in as <strong>@${escapeHtml(input.login)}</strong>.</p>
<form method="post" action="/api/auth/logout">
<input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
<p><button type="submit">Sign out</button></p>
</form>`,
  );
}
