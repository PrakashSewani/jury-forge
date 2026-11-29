// Minimal HTML for the steps that need a browser (WP 1-16a): the manifest flow is a form post to
// GitHub and a redirect back. No JavaScript, no external resources, and a strict CSP. The real
// setup UI is WP 1-41; these pages keep the flow usable until then and stay a fallback.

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
