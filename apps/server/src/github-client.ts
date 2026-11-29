// A minimal GitHub client for setup (WP 1-16a; owner decision 2026-11-29). Until the egress
// module (WP 1-18) it is the only outbound HTTP path, so it is narrow on purpose:
// - it reaches only the pinned origins (`https://api.github.com`, and `https://github.com` for the
//   OAuth token exchange); any other URL is refused before a socket opens;
// - no redirects (undici's `request` follows none), a 10 s timeout, and a 1 MiB body cap;
// - `HTTPS_PROXY` / `NO_PROXY` from the environment are honoured (undici's EnvHttpProxyAgent);
// - a generic User-Agent, with nothing about the operator in it.
// The calls are the manifest conversion and `GET /app` with the App JWT (WP 1-16a), and the OAuth
// code exchange, `GET /user`, and `GET /user/installations` with the user's token (WP 1-16b). The
// user's token is used for those calls and then dropped; it is never stored. WP 1-18 moves this
// under the general egress dispatcher; WP 1-24 adds Octokit behind the forge adapter.

import { type Dispatcher, EnvHttpProxyAgent, request } from 'undici';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;

export interface GithubResponse {
  status: number;
  body: unknown;
}

export type GithubTransport = (input: {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  /** A JSON body, sent with `content-type: application/json`. */
  json?: Record<string, string>;
}) => Promise<GithubResponse>;

export class GithubUnreachableError extends Error {
  override name = 'GithubUnreachableError';
}

/** A transport over undici, limited to `allowedOrigins`. Tests pass a local origin. */
export function createGithubTransport(
  options: { allowedOrigins?: readonly string[]; dispatcher?: Dispatcher } = {},
): GithubTransport {
  const allowed = new Set(options.allowedOrigins ?? [GITHUB_API, GITHUB_WEB]);
  const dispatcher = options.dispatcher ?? new EnvHttpProxyAgent();
  return async ({ method, url, headers, json }) => {
    const target = new URL(url);
    if (!allowed.has(target.origin) || target.username !== '' || target.password !== '') {
      throw new GithubUnreachableError(`Refused: ${target.origin} is not a GitHub origin.`);
    }
    let response: Dispatcher.ResponseData;
    try {
      response = await request(target, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'jury-forge',
          ...(json === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        dispatcher,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new GithubUnreachableError(`GitHub did not answer: ${errorCode(error)}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += (chunk as Buffer).length;
        if (size > MAX_RESPONSE_BYTES) {
          response.body.destroy();
          throw new GithubUnreachableError('GitHub sent more than 1 MiB.');
        }
        chunks.push(chunk as Buffer);
      }
    } catch (error) {
      if (error instanceof GithubUnreachableError) throw error;
      throw new GithubUnreachableError(`GitHub's answer was cut off: ${errorCode(error)}`);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.statusCode, body };
  };
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown; name?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'unknown';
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
