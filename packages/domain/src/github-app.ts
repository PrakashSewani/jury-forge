// The GitHub App's pinned surface and its manifest (first-run-setup Stage 2; deployment.md §2;
// WP 1-16a). Least privilege, owner-approved 2026-11-15: any change is a security-review change,
// not a setup toggle. Pure: the origin and the callback come from the caller.
//
// `installation` and `installation_repositories` are delivered to every App and cannot be
// subscribed in a manifest, so they are not in REQUIRED_EVENTS.

export const REQUIRED_PERMISSIONS = {
  checks: 'write',
  contents: 'read',
  issues: 'write',
  metadata: 'read',
  pull_requests: 'write',
} as const satisfies Record<string, 'read' | 'write'>;

export const REQUIRED_EVENTS = [
  'check_run',
  'issue_comment',
  'pull_request',
  'pull_request_review_comment',
] as const;

/** The paths the manifest records; stable interfaces (deployment.md §2). */
export const WEBHOOK_PATH = '/api/webhooks/github';
export const OAUTH_CALLBACK_PATH = '/api/auth/github/callback';
export const MANIFEST_CALLBACK_PATH = '/setup/github/manifest/callback';

export interface AppSurfaceDiff {
  /** Permissions missing, or granted at a lower level than required. */
  missingPermissions: string[];
  /** Permissions beyond the pinned set, or at a higher level. */
  extraPermissions: string[];
  missingEvents: string[];
  extraEvents: string[];
}

/** Compares what GitHub reports for the App with the pinned surface. Exact match only. */
export function diffAppSurface(
  permissions: Readonly<Record<string, string>>,
  events: readonly string[],
): AppSurfaceDiff {
  const missingPermissions: string[] = [];
  const extraPermissions: string[] = [];
  const required = REQUIRED_PERMISSIONS as Readonly<Record<string, string>>;
  for (const [name, level] of Object.entries(required)) {
    const granted = permissions[name];
    if (granted === undefined || (level === 'write' && granted !== 'write')) {
      missingPermissions.push(`${name}:${level}`);
    } else if (granted !== level) {
      extraPermissions.push(`${name}:${granted}`);
    }
  }
  for (const [name, granted] of Object.entries(permissions)) {
    if (!(name in required)) extraPermissions.push(`${name}:${granted}`);
  }
  const wanted = new Set<string>(REQUIRED_EVENTS);
  const got = new Set(events);
  return {
    missingPermissions: missingPermissions.sort(),
    extraPermissions: extraPermissions.sort(),
    missingEvents: [...wanted].filter((event) => !got.has(event)).sort(),
    extraEvents: [...got].filter((event) => !wanted.has(event)).sort(),
  };
}

export function surfaceMatches(diff: AppSurfaceDiff): boolean {
  return (
    diff.missingPermissions.length === 0 &&
    diff.extraPermissions.length === 0 &&
    diff.missingEvents.length === 0 &&
    diff.extraEvents.length === 0
  );
}

export interface ManifestInput {
  /** The stored origin, `https://<host>`. */
  origin: string;
  /** Where GitHub sends the browser back: the loopback setup listener (owner decision 2026-11-29). */
  redirectUrl: string;
}

export interface AppManifest {
  name: string;
  url: string;
  hook_attributes: { url: string; active: true };
  redirect_url: string;
  callback_urls: string[];
  public: false;
  request_oauth_on_install: false;
  default_permissions: typeof REQUIRED_PERMISSIONS;
  default_events: string[];
}

/** GitHub caps an App name at 34 characters; the operator can still edit it on GitHub. */
export const APP_NAME_MAX = 34;

export function buildManifest(input: ManifestInput): AppManifest {
  const host = new URL(input.origin).host;
  return {
    name: `Jury Forge ${host}`.slice(0, APP_NAME_MAX).trim(),
    url: input.origin,
    hook_attributes: { url: `${input.origin}${WEBHOOK_PATH}`, active: true },
    redirect_url: input.redirectUrl,
    callback_urls: [`${input.origin}${OAUTH_CALLBACK_PATH}`],
    public: false,
    request_oauth_on_install: false,
    default_permissions: REQUIRED_PERMISSIONS,
    default_events: [...REQUIRED_EVENTS],
  };
}

/**
 * GitHub's "create an App from a manifest" page: the user's account, or an organization they own.
 * The login is checked against GitHub's rules so it cannot change the path.
 */
export function manifestPostUrl(owner: string | null): string {
  if (owner === null) return 'https://github.com/settings/apps/new';
  if (!isGithubLogin(owner)) throw new RangeError('not a GitHub organization login');
  return `https://github.com/organizations/${owner}/settings/apps/new`;
}

/** 1–39 alphanumerics or single hyphens, not starting or ending with a hyphen. */
export function isGithubLogin(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(value);
}

/**
 * GitHub's OAuth authorization URL for the App's own OAuth client, with PKCE (RFC 7636, S256).
 * The redirect is always the stored origin's callback, never built from a request (ADR-0021).
 */
export function oauthAuthorizeUrl(input: {
  clientId: string;
  origin: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', `${input.origin}${OAUTH_CALLBACK_PATH}`);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('allow_signup', 'false');
  return url.toString();
}

/**
 * The ADR-0036 hook-config half of the `front` proof: GitHub still verifies the webhook's
 * certificate (`insecure_ssl` is 0) and delivers to this origin's webhook path. The other half is
 * a signed delivery on this origin, checked by the caller.
 */
export type FrontProofResult =
  | { ok: true }
  | { ok: false; reason: 'insecure_ssl' | 'url_missing' | 'url_mismatch' };

export function checkFrontHookConfig(
  config: { url: string | null; insecureSsl: string | null },
  origin: string,
): FrontProofResult {
  // GitHub documents 0 as the default; a missing value is not taken as proof.
  if (config.insecureSsl?.trim() !== '0') return { ok: false, reason: 'insecure_ssl' };
  if (config.url === null) return { ok: false, reason: 'url_missing' };
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    return { ok: false, reason: 'url_mismatch' };
  }
  if (url.origin !== origin || url.pathname !== WEBHOOK_PATH) {
    return { ok: false, reason: 'url_mismatch' };
  }
  return { ok: true };
}
