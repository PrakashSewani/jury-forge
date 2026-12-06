// Minimal HTML for the steps that need a browser: the manifest flow (WP 1-16a) and the claim and
// sign-in (WP 1-16b) are form posts and redirects through GitHub. No JavaScript, no external
// resources, and a strict CSP. The real setup UI is WP 1-41; these pages keep the flow usable until
// then and stay a fallback.

import type { ManifestHandoff } from './github-app-step.ts';
import type { InstallationView, SelectedView, WebhookStatus } from './github-setup-service.ts';
import type { OriginMoveResult } from './origin-move-service.ts';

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
/** The owner's GitHub steps on `/` (WP 1-16c); each half is an error text when GitHub failed. */
export interface HomeSetup {
  installations:
    | { selected: SelectedView | null; installations: InstallationView[]; install_url: string }
    | { error: string };
  webhook: WebhookStatus | { error: string };
  /** The origin and the re-authentication, for the move (WP 1-16d). */
  origin: HomeOrigin | { error: string };
}

export interface HomeOrigin {
  url: string | null;
  /** `PUBLIC_URL` sets it: the move is an environment change. */
  frozen: boolean;
  tls_mode: 'caddy' | 'front';
  /** When the session's re-authentication stops counting, or null when it does not count now. */
  reauth_until: string | null;
}

export function homePage(input: { login: string; csrf: string; setup?: HomeSetup } | null): string {
  if (input === null) {
    return page(
      'Jury Forge',
      `<p>You are not signed in.</p>
<p><a href="/api/auth/github">Sign in with GitHub</a></p>`,
    );
  }
  const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">`;
  return page(
    'Jury Forge',
    `<p>Signed in as <strong>@${escapeHtml(input.login)}</strong>.</p>
${
  input.setup === undefined
    ? ''
    : `${installationSection(input.setup.installations, csrf)}
${webhookSection(input.setup.webhook, csrf)}
${originSection(input.setup.origin, csrf)}`
}
<form method="post" action="/api/auth/logout">
${csrf}
<p><button type="submit">Sign out</button></p>
</form>`,
  );
}

function installationSection(view: HomeSetup['installations'], csrf: string): string {
  const title = '<h2>GitHub installation</h2>';
  if ('error' in view)
    return `${title}
<p>Could not read the installations: ${escapeHtml(view.error)}</p>`;
  if (view.selected !== null) {
    return `${title}
<p>Reviewing pull requests in <strong>${escapeHtml(view.selected.account)}</strong> (${view.selected.account_type}, installation ${view.selected.id}).</p>`;
  }
  if (view.installations.length === 0) {
    return `${title}
<p>The App is not installed anywhere yet. <a href="${escapeHtml(view.install_url)}">Install it on GitHub</a>, then reload this page.</p>`;
  }
  const options = view.installations
    .map(
      (i) =>
        `<p><input type="radio" id="i-${i.id}" name="installation_id" value="${i.id}" required${i.suspended ? ' disabled' : ''}> <label for="i-${i.id}">${escapeHtml(i.account)} (${i.account_type}, ${i.repository_selection === 'all' ? 'all repositories' : 'selected repositories'}${i.suspended ? ', suspended' : ''})</label></p>`,
    )
    .join('\n');
  return `${title}
<p>Choose the installation this instance reviews. v1 reviews one.</p>
<form method="post" action="/api/setup/installation">
${csrf}
${options}
<p><button type="submit">Use this installation</button></p>
</form>`;
}

function webhookSection(view: HomeSetup['webhook'], csrf: string): string {
  const title = '<h2>Webhook</h2>';
  if ('error' in view)
    return `${title}
<p>Could not read the webhook state: ${escapeHtml(view.error)}</p>`;
  const state =
    view.verified === null
      ? '<p>Not verified yet: no signed delivery has reached this origin.</p>'
      : `<p>Webhook verified · <code>${escapeHtml(view.verified.delivery)}</code> (${escapeHtml(view.verified.event)}, ${escapeHtml(view.verified.at)}).</p>`;
  const requested =
    view.requested_at === null
      ? ''
      : `<p>Last test requested at ${escapeHtml(view.requested_at)}. Reload to see the result.</p>`;
  const front =
    view.tls_mode !== 'front'
      ? ''
      : view.front_proof === null
        ? '<p>TLS ends in front of this instance: the proof runs after a verified delivery.</p>'
        : view.front_proof.ok
          ? '<p>TLS ends in front of this instance, and GitHub verifies its certificate (<code>tls_front</code>).</p>'
          : `<p>TLS ends in front of this instance, and the proof failed: <code>${escapeHtml(view.front_proof.reason ?? 'unknown')}</code>. Set the App's webhook to verify SSL and to <code>${escapeHtml(view.webhook_url ?? '')}</code>.</p>`;
  return `${title}
<p>GitHub delivers to <code>${escapeHtml(view.webhook_url ?? '')}</code>.</p>
${state}
${requested}
${front}
<form method="post" action="/api/setup/webhook-test">
${csrf}
<p><button type="submit">Ask GitHub to redeliver its latest webhook</button></p>
</form>`;
}

function originSection(view: HomeSetup['origin'], csrf: string): string {
  const title = '<h2>Origin</h2>';
  if ('error' in view)
    return `${title}
<p>Could not read the origin: ${escapeHtml(view.error)}</p>`;
  const where = `<p>This instance answers at <code>${escapeHtml(view.url ?? 'no origin yet')}</code>.</p>`;
  if (view.frozen) {
    return `${title}
${where}
<p>The environment variable <code>PUBLIC_URL</code> sets it. To move it, change the variable and restart.</p>`;
  }
  const reauth =
    view.reauth_until === null
      ? '<p>Moving the origin needs a fresh sign-in with GitHub (valid for 5 minutes). It is not confirmed now.</p>'
      : `<p>Confirmed with GitHub until ${escapeHtml(view.reauth_until)}.</p>`;
  return `${title}
${where}
${reauth}
<form method="post" action="/api/auth/reauth">
${csrf}
<p><button type="submit">Confirm it is me with GitHub</button></p>
</form>
<form method="post" action="/api/setup/origin/move">
${csrf}
<p><label for="m-origin">Move to a new origin, https://&lt;host&gt;</label><br><input id="m-origin" name="origin" type="url" placeholder="https://jury.example.com" required></p>
<p><input id="m-front" name="tls_front" type="checkbox" value="true"${view.tls_mode === 'front' ? ' checked' : ''}> <label for="m-front">I terminate TLS in front of Jury Forge</label></p>
<p>The webhook URL on GitHub is updated for you. You then replace the callback URL by hand, and every session ends.</p>
<p><button type="submit">Move the origin</button></p>
</form>`;
}

/** The move's confirmation (ADR-0039 §3-4): what is left to do on GitHub. */
export function originMovedPage(moved: OriginMoveResult): string {
  return page(
    'Origin moved',
    `<p>The origin is now <strong>${escapeHtml(moved.origin)}</strong> (it was <code>${escapeHtml(moved.previous_origin)}</code>).
GitHub's webhook URL is already <code>${escapeHtml(moved.webhook_url)}</code>. ${moved.sessions_ended} session(s) ended.</p>
<p>One step is yours, because GitHub offers no API for it:</p>
<ol>
<li>Open <a href="${escapeHtml(moved.github_settings_url)}">the App's settings on GitHub</a>.</li>
<li>Replace the <em>Callback URL</em> with <code>${escapeHtml(moved.callback_url)}</code> and save.</li>
<li>Open <a href="${escapeHtml(moved.origin)}">${escapeHtml(moved.origin)}</a> and sign in. Signing in is what confirms the callback URL.</li>
</ol>
<p>Until then nobody can sign in: GitHub shows its own error and does not come back here. This page
is not shown again; the same URLs are in the setup state on the host
(<code>/setup/api/state</code>, <code>origin_move</code>). The webhook test and, behind a proxy, the TLS
proof run again for the new origin.</p>`,
  );
}
