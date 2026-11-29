// A minimal GitHub client for setup (WP 1-16a; owner decision 2026-11-29). Until the egress
// module (WP 1-18) it is the only outbound HTTP path, so it is narrow on purpose:
// - it reaches only the pinned origins (`https://api.github.com`); any other URL is refused before
//   a socket opens;
// - no redirects (undici's `request` follows none), a 10 s timeout, and a 1 MiB body cap;
// - `HTTPS_PROXY` / `NO_PROXY` from the environment are honoured (undici's EnvHttpProxyAgent);
// - a generic User-Agent, with nothing about the operator in it.
// The setup calls are the manifest conversion and `GET /app` with the App JWT. WP 1-18 moves this
// under the general egress dispatcher; WP 1-24 adds Octokit behind the forge adapter.

import { type Dispatcher, EnvHttpProxyAgent, request } from 'undici';

export const GITHUB_API = 'https://api.github.com';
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
}) => Promise<GithubResponse>;

export class GithubUnreachableError extends Error {
  override name = 'GithubUnreachableError';
}

/** A transport over undici, limited to `allowedOrigins`. Tests pass a local origin. */
export function createGithubTransport(
  options: { allowedOrigins?: readonly string[]; dispatcher?: Dispatcher } = {},
): GithubTransport {
  const allowed = new Set(options.allowedOrigins ?? [GITHUB_API]);
  const dispatcher = options.dispatcher ?? new EnvHttpProxyAgent();
  return async ({ method, url, headers }) => {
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
          ...headers,
        },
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
