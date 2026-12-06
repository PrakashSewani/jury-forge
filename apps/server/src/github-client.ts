// A minimal GitHub client for setup (WP 1-16a; owner decision 2026-11-29). Until the egress
// module (WP 1-18) it is the only outbound HTTP path, so it is narrow on purpose:
// - it reaches only the pinned origins (`https://api.github.com`, and `https://github.com` for the
//   OAuth token exchange); any other URL is refused before a socket opens;
// - no redirects (undici's `request` follows none), a 10 s timeout, and a 1 MiB body cap;
// - `HTTPS_PROXY` / `NO_PROXY` from the environment are honoured (undici's EnvHttpProxyAgent);
// - a generic User-Agent, with nothing about the operator in it.
// The calls are the manifest conversion and `GET /app` with the App JWT (WP 1-16a), and the OAuth
// code exchange, `GET /user`, and `GET /user/installations` with the user's token (WP 1-16b). The
// user's token is used for those calls and then dropped; it is never stored. WP 1-16c adds the
// App's installations, its webhook deliveries and redelivery, and its hook config (App JWT). WP 1-16d
// adds `PATCH /app/hook/config`, which moves the webhook URL (ADR-0039).
// WP 1-18 moves this under the general egress dispatcher; WP 1-24 adds Octokit behind the forge
// adapter.

import {
  createEgress,
  type Egress,
  EgressRefusal,
  type EgressRule,
  EgressTransportError,
} from '@jury-forge/gateway';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;

/** The only origins the setup calls may reach: hosted rules, so HTTPS and public addresses only. */
export const GITHUB_RULES: readonly EgressRule[] = [
  { kind: 'hosted', origin: GITHUB_API },
  { kind: 'hosted', origin: GITHUB_WEB },
];

export interface GithubResponse {
  status: number;
  body: unknown;
}

export type GithubTransport = (input: {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  /** A JSON body, sent with `content-type: application/json`. */
  json?: Record<string, string>;
}) => Promise<GithubResponse>;

export class GithubUnreachableError extends Error {
  override name = 'GithubUnreachableError';
}

/**
 * A transport over the egress module (WP 1-18): the one outbound path, with the allowlist, the
 * address rule at connect time, no redirects, a 10 s cap, and a 1 MiB cap. Tests pass an `egress`
 * with a local rule. `HTTPS_PROXY` is the proxy when set; `NO_PROXY` is not read.
 */
export function createGithubTransport(
  options: { egress?: Egress; env?: Readonly<Record<string, string | undefined>> } = {},
): GithubTransport {
  const env = options.env ?? process.env;
  const egress =
    options.egress ??
    createEgress({
      rules: GITHUB_RULES,
      proxyUrl: env['HTTPS_PROXY'] ?? env['https_proxy'] ?? null,
    });
  return async ({ method, url, headers, json }) => {
    let answer: Awaited<ReturnType<Egress['request']>>;
    try {
      answer = await egress.request(url, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'jury-forge',
          ...(json === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
      });
    } catch (error) {
      if (error instanceof EgressRefusal) {
        const origin = safeOrigin(url);
        throw new GithubUnreachableError(
          error.reason === 'not_allowlisted'
            ? `Refused: ${origin} is not a GitHub origin.`
            : `Refused: ${origin} (${error.reason}).`,
        );
      }
      if (error instanceof EgressTransportError) {
        if (error.code === 'too_large')
          throw new GithubUnreachableError('GitHub sent more than 1 MiB.');
        throw new GithubUnreachableError(`GitHub did not answer: ${error.detail ?? error.code}`);
      }
      throw error;
    }
    const text = answer.body.toString('utf8');
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: answer.status, body };
  };
}

/** An origin for a message, or a placeholder when the URL does not parse. */
function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'that URL';
  }
}

// ---------------------------------------------------------------------------------------------
// The two setup calls

/** What the manifest conversion returns; secrets are kept only until they are sealed. */
export interface ConvertedApp {
  id: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  pem: string;
  ownerLogin: string;
  ownerType: 'user' | 'organization';
  htmlUrl: string;
  permissions: Record<string, string>;
  events: string[];
}

export interface AppInfo {
  id: number;
  slug: string;
  clientId: string;
  ownerLogin: string;
  ownerType: 'user' | 'organization';
  htmlUrl: string;
  permissions: Record<string, string>;
  events: string[];
}

export class GithubApiError extends Error {
  override name = 'GithubApiError';
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** GitHub's manifest codes are short and URL-safe; anything else never leaves the process. */
const CODE = /^[A-Za-z0-9_-]{1,128}$/;

export async function convertManifest(
  transport: GithubTransport,
  code: string,
): Promise<ConvertedApp> {
  if (!CODE.test(code)) throw new GithubApiError(400, 'The manifest code is not valid.');
  const response = await transport({
    method: 'POST',
    url: `${GITHUB_API}/app-manifests/${code}/conversions`,
    headers: {},
  });
  if (response.status !== 201) {
    throw new GithubApiError(
      response.status,
      `GitHub refused the manifest code (${response.status}).`,
    );
  }
  const b = record(response.body);
  const app = appInfo(b);
  const clientSecret = text(b['client_secret']);
  const webhookSecret = text(b['webhook_secret']);
  const pem = text(b['pem']);
  if (clientSecret === null || webhookSecret === null || pem === null) {
    throw new GithubApiError(502, 'GitHub returned an App without its credentials.');
  }
  return { ...app, clientSecret, webhookSecret, pem };
}

export async function getAuthenticatedApp(
  transport: GithubTransport,
  jwt: string,
): Promise<AppInfo> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/app`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused the App credentials (${response.status}).`,
    );
  }
  return appInfo(record(response.body));
}

function appInfo(b: Record<string, unknown>): AppInfo {
  const owner = record(b['owner']);
  const id = b['id'];
  const slug = text(b['slug']);
  const clientId = text(b['client_id']);
  const ownerLogin = text(owner['login']);
  const htmlUrl = text(b['html_url']);
  const ownerType =
    owner['type'] === 'Organization' ? 'organization' : owner['type'] === 'User' ? 'user' : null;
  const permissions = record(b['permissions']);
  const events = b['events'];
  if (
    !Number.isSafeInteger(id) ||
    (id as number) <= 0 ||
    slug === null ||
    clientId === null ||
    ownerLogin === null ||
    htmlUrl === null ||
    ownerType === null ||
    !Object.values(permissions).every((level) => typeof level === 'string') ||
    !Array.isArray(events) ||
    !events.every((event) => typeof event === 'string')
  ) {
    throw new GithubApiError(502, 'GitHub returned an App in an unexpected shape.');
  }
  return {
    id: id as number,
    slug,
    clientId,
    ownerLogin,
    ownerType,
    htmlUrl,
    permissions: permissions as Record<string, string>,
    events: events as string[],
  };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

// ---------------------------------------------------------------------------------------------
// OAuth, for the claim and sign-in (WP 1-16b)

export interface GithubUser {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

/** OAuth refused the code (expired, reused, wrong verifier): the user starts again. */
export class OAuthCodeError extends Error {
  override name = 'OAuthCodeError';
  readonly error: string;
  constructor(error: string) {
    super(`GitHub refused the sign-in code (${error}).`);
    this.error = error;
  }
}

export async function exchangeOAuthCode(
  transport: GithubTransport,
  input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
): Promise<string> {
  if (!CODE.test(input.code)) throw new OAuthCodeError('bad_verification_code');
  const response = await transport({
    method: 'POST',
    url: `${GITHUB_WEB}/login/oauth/access_token`,
    headers: { accept: 'application/json' },
    json: {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    },
  });
  const b = record(response.body);
  const token = text(b['access_token']);
  if (response.status === 200 && token !== null) return token;
  const error = text(b['error']);
  if (error !== null) throw new OAuthCodeError(error);
  throw new GithubApiError(response.status, `GitHub's token endpoint answered ${response.status}.`);
}

export async function getUser(transport: GithubTransport, userToken: string): Promise<GithubUser> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/user`,
    headers: { authorization: `Bearer ${userToken}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused the user token (${response.status}).`,
    );
  }
  const b = record(response.body);
  const login = text(b['login']);
  if (!Number.isSafeInteger(b['id']) || (b['id'] as number) <= 0 || login === null) {
    throw new GithubApiError(502, 'GitHub returned a user in an unexpected shape.');
  }
  return { id: b['id'] as number, login, name: text(b['name']), avatarUrl: text(b['avatar_url']) };
}

/** The App's installations the user can see (GitHub App user tokens list only that App's). */
export async function listUserInstallations(
  transport: GithubTransport,
  userToken: string,
): Promise<{ id: number; appId: number; account: string }[]> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/user/installations?per_page=100`,
    headers: { authorization: `Bearer ${userToken}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to list installations (${response.status}).`,
    );
  }
  const list = record(response.body)['installations'];
  if (!Array.isArray(list))
    throw new GithubApiError(502, 'GitHub returned installations in an unexpected shape.');
  return list.flatMap((item) => {
    const i = record(item);
    const account = text(record(i['account'])['login']);
    return Number.isSafeInteger(i['id']) && Number.isSafeInteger(i['app_id']) && account !== null
      ? [{ id: i['id'] as number, appId: i['app_id'] as number, account }]
      : [];
  });
}

// ---------------------------------------------------------------------------------------------
// The App's installations and webhook, with the App JWT (WP 1-16c)

export interface AppInstallation {
  id: number;
  appId: number;
  account: { login: string; type: 'user' | 'organization' };
  repositorySelection: 'all' | 'selected';
  suspended: boolean;
}

/** Every installation of the App (`GET /app/installations`, first 100; v1 stores one). */
export async function listAppInstallations(
  transport: GithubTransport,
  jwt: string,
): Promise<AppInstallation[]> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/app/installations?per_page=100`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to list the App's installations (${response.status}).`,
    );
  }
  if (!Array.isArray(response.body)) {
    throw new GithubApiError(502, 'GitHub returned installations in an unexpected shape.');
  }
  // An enterprise-level installation has no login; v1 reviews user and organization accounts.
  return response.body.flatMap((item) => {
    const installation = appInstallation(record(item));
    return installation === null ? [] : [installation];
  });
}

/** One installation, or null when GitHub has none with that id (404). */
export async function getAppInstallation(
  transport: GithubTransport,
  jwt: string,
  id: number,
): Promise<AppInstallation | null> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/app/installations/${id}`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status === 404) return null;
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to read the installation (${response.status}).`,
    );
  }
  const installation = appInstallation(record(response.body));
  if (installation === null) {
    throw new GithubApiError(502, 'GitHub returned an installation in an unexpected shape.');
  }
  return installation;
}

function appInstallation(i: Record<string, unknown>): AppInstallation | null {
  const account = record(i['account']);
  const login = text(account['login']);
  const type =
    account['type'] === 'Organization'
      ? 'organization'
      : account['type'] === 'User'
        ? 'user'
        : null;
  const selection = i['repository_selection'];
  if (
    !Number.isSafeInteger(i['id']) ||
    (i['id'] as number) <= 0 ||
    !Number.isSafeInteger(i['app_id']) ||
    login === null ||
    type === null ||
    (selection !== 'all' && selection !== 'selected')
  ) {
    return null;
  }
  return {
    id: i['id'] as number,
    appId: i['app_id'] as number,
    account: { login, type },
    repositorySelection: selection,
    suspended: i['suspended_at'] !== null && i['suspended_at'] !== undefined,
  };
}

export interface HookDelivery {
  id: number;
  guid: string;
  event: string;
  deliveredAt: string;
}

/** The App webhook's recent deliveries, newest first (`GET /app/hook/deliveries`). */
export async function listHookDeliveries(
  transport: GithubTransport,
  jwt: string,
): Promise<HookDelivery[]> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/app/hook/deliveries?per_page=25`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to list webhook deliveries (${response.status}).`,
    );
  }
  if (!Array.isArray(response.body)) {
    throw new GithubApiError(502, 'GitHub returned deliveries in an unexpected shape.');
  }
  const deliveries = response.body.flatMap((item) => {
    const d = record(item);
    const guid = text(d['guid']);
    const event = text(d['event']);
    const deliveredAt = text(d['delivered_at']);
    return Number.isSafeInteger(d['id']) && guid !== null && event !== null && deliveredAt !== null
      ? [{ id: d['id'] as number, guid, event, deliveredAt }]
      : [];
  });
  return deliveries.sort((a, b) => Date.parse(b.deliveredAt) - Date.parse(a.deliveredAt));
}

/** Asks GitHub to deliver a past delivery again (`POST .../attempts`, 202). */
export async function redeliverHookDelivery(
  transport: GithubTransport,
  jwt: string,
  deliveryId: number,
): Promise<void> {
  if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0) {
    throw new GithubApiError(400, 'The delivery id is not valid.');
  }
  const response = await transport({
    method: 'POST',
    url: `${GITHUB_API}/app/hook/deliveries/${deliveryId}/attempts`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status !== 202) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to redeliver the webhook (${response.status}).`,
    );
  }
}

export interface HookConfig {
  url: string | null;
  /** `insecure_ssl` as GitHub sent it (string or number), or null when absent. */
  insecureSsl: string | null;
}

/** The App webhook's configuration (`GET /app/hook/config`); the secret is never read. */
export async function getHookConfig(transport: GithubTransport, jwt: string): Promise<HookConfig> {
  const response = await transport({
    method: 'GET',
    url: `${GITHUB_API}/app/hook/config`,
    headers: { authorization: `Bearer ${jwt}` },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to read the webhook configuration (${response.status}).`,
    );
  }
  const b = record(response.body);
  const insecure = b['insecure_ssl'];
  return {
    url: text(b['url']),
    insecureSsl:
      typeof insecure === 'string'
        ? insecure
        : typeof insecure === 'number'
          ? String(insecure)
          : null,
  };
}

/**
 * Moves the App webhook's URL (`PATCH /app/hook/config`, App JWT; ADR-0039 §2). It sends the URL
 * and nothing else: never the secret, and never `insecure_ssl`, so GitHub keeps verifying the
 * certificate. GitHub answers with the new configuration; the URL in it must be the one sent.
 */
export async function setHookUrl(
  transport: GithubTransport,
  jwt: string,
  url: string,
): Promise<void> {
  const response = await transport({
    method: 'PATCH',
    url: `${GITHUB_API}/app/hook/config`,
    headers: { authorization: `Bearer ${jwt}` },
    json: { url },
  });
  if (response.status !== 200) {
    throw new GithubApiError(
      response.status,
      `GitHub refused to change the webhook URL (${response.status}).`,
    );
  }
  if (text(record(response.body)['url']) !== url) {
    throw new GithubApiError(502, 'GitHub did not apply the new webhook URL.');
  }
}
