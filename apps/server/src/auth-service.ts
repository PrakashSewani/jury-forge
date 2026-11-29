// The first-owner claim and sign-in (first-run-setup Stage 3; security.md §5; WP 1-16b).
//
// The claim crosses two origins:
// 1. On the loopback setup listener, `POST /setup/api/claim` takes the bootstrap token. It needs the
//    origin and the App (else `setup_step_out_of_order`, acceptance criterion 20). It stores a
//    single-use `owner_claim` intent with a PKCE verifier and sends the browser to GitHub's OAuth
//    page for the App's own client.
// 2. GitHub sends the browser to `{ORIGIN}/api/auth/github/callback` (the stored origin; Host
//    pinned). The callback uses the intent once, exchanges the code, and reads `/user` and
//    `/user/installations`. The user must see an installation of this App (owner decision
//    2026-11-29); there is no email check (owner decision 2026-11-29). Nothing is written yet:
//    an `owner_claim_confirm` intent holds the identity, and a short-lived `__Host-` cookie holds
//    its nonce. The page shows who will become the owner.
// 3. `POST /api/auth/github/claim` confirms: the Origin header must be the stored origin, the form's
//    CSRF token must match the cookie's nonce, and the confirmation intent is used once. Then the
//    store claims in one transaction and opens the first session.
// After the claim, `GET /api/auth/github` starts a sign-in with a `login` intent. MVP has one
// operator: only the owner's GitHub account may sign in (`not_owner`, audited).
//
// The user's GitHub token is used for the three reads and dropped. Sessions are random 256-bit
// tokens, stored hashed. CSRF: SameSite=Lax, the exact Origin, and a token derived from the
// cookie's secret (security.md §5). The public sign-in start and callback are reachable before
// sign-in and write rows, so they are limited per client (10 a minute) and globally (60 a minute).
// The client is `request.ip`: behind `TRUSTED_PROXIES`, the visitor; that is also the audit `ip`
// (WP 1-16c).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseSetupRequest, SetupTokenRequestSchema } from '@jury-forge/contracts';
import { type MasterKey, open } from '@jury-forge/crypto';
import {
  acceptsBootstrapToken,
  createTokenBucket,
  OAUTH_CALLBACK_PATH,
  oauthAuthorizeUrl,
  type TokenBucket,
  takeToken,
} from '@jury-forge/domain';
import {
  type ActiveSession,
  appendAudit,
  type Claimant,
  claimInstance,
  consumeSetupIntent,
  createSetupIntent,
  InstanceClaimedError,
  instanceOrgId,
  readAppSecret,
  readGithubApp,
  readOwner,
  readSetupState,
  revokeSession,
  type Store,
  signIn,
  useSession,
} from '@jury-forge/store';
import {
  exchangeOAuthCode,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getUser,
  listUserInstallations,
  OAuthCodeError,
} from './github-client.ts';
import {
  parsed,
  SetupProblem,
  type SetupRequestContext,
  type SetupService,
} from './setup-service.ts';

export const SESSION_COOKIE = '__Host-jf_session';
export const CLAIM_COOKIE = '__Host-jf_claim';
export const CLAIM_COOKIE_MAX_AGE_S = 10 * 60;
export const SESSION_COOKIE_MAX_AGE_S = 7 * 24 * 60 * 60;
/** Sign-in starts and callbacks a minute, across all clients, before any intent is looked up. */
export const CALLBACK_BURST = 60;
/** The same, per client address (WP 1-16c), so one client cannot use up the global limit. */
export const CLIENT_BURST = 10;
/** Client buckets kept; past it the oldest is dropped (it then starts full again). */
export const CLIENT_BUCKETS_MAX = 10_000;

export interface AuthContext extends SetupRequestContext {
  userAgent?: string | null;
}

export type CallbackResult =
  | {
      kind: 'confirm';
      claimant: Claimant;
      /** For the claim cookie; never shown. */
      nonce: string;
      /** The confirm form's CSRF token. */
      csrf: string;
      installations: string[];
    }
  | { kind: 'session'; sessionToken: string };

export interface AuthServiceOptions {
  store: Store;
  setup: Pick<SetupService, 'authorize'>;
  origin: { current(): Promise<{ origin: { url: string } | null }> };
  github: GithubTransport;
  masterKey: MasterKey;
  now?: () => number;
}

export class AuthService {
  readonly #o: AuthServiceOptions;
  readonly #now: () => number;
  #callbacks: TokenBucket;
  readonly #clients = new Map<string, TokenBucket>();

  constructor(options: AuthServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#callbacks = createTokenBucket(CALLBACK_BURST, 60_000, this.#now());
  }

  /** Loopback `POST /setup/api/claim`: the token, then GitHub's OAuth page. */
  async startClaim(
    body: unknown,
    context: SetupRequestContext,
  ): Promise<{ authorize_url: string; expires_at: string }> {
    const request = parsed(parseSetupRequest(SetupTokenRequestSchema, body));
    const { tokenId } = await this.#o.setup.authorize(request.token, context);
    const { origin, clientId } = await this.#originAndApp();
    const { state, verifier, challenge } = newOAuthState();
    const intent = await createSetupIntent(this.#o.store, {
      purpose: 'owner_claim',
      stateHash: sha256(state),
      tokenId,
      pkceVerifier: verifier,
    });
    return {
      authorize_url: oauthAuthorizeUrl({ clientId, origin, state, codeChallenge: challenge }),
      expires_at: intent.expiresAt.toISOString(),
    };
  }

  /** Public `GET /api/auth/github`: sign in after the claim. It writes a row, so it is limited. */
  async startLogin(context: SetupRequestContext): Promise<{ authorize_url: string }> {
    this.#limit(context.ip);
    if (acceptsBootstrapToken(await readSetupState(this.#o.store))) {
      throw new SetupProblem(
        409,
        'setup_step_out_of_order',
        'This instance has no owner yet. Finish setup on the host first.',
      );
    }
    const { origin, clientId } = await this.#originAndApp();
    const { state, verifier, challenge } = newOAuthState();
    await createSetupIntent(this.#o.store, {
      purpose: 'login',
      stateHash: sha256(state),
      tokenId: null,
      pkceVerifier: verifier,
    });
    return {
      authorize_url: oauthAuthorizeUrl({ clientId, origin, state, codeChallenge: challenge }),
    };
  }

  /** Public `GET /api/auth/github/callback`. */
  async callback(query: unknown, context: AuthContext): Promise<CallbackResult> {
    const q = (typeof query === 'object' && query !== null ? query : {}) as Record<string, unknown>;
    if (typeof q['error'] === 'string') {
      throw new SetupProblem(400, 'oauth_denied', 'GitHub sign-in was cancelled or refused.', {
        reason: q['error'].slice(0, 64),
      });
    }
    const code = q['code'];
    const state = q['state'];
    if (typeof code !== 'string' || typeof state !== 'string' || state.length > 128) {
      throw new SetupProblem(400, 'invalid_request', 'The sign-in link is incomplete.');
    }
    this.#limit(context.ip);

    const stateHash = sha256(state);
    let purpose: 'owner_claim' | 'login' = 'owner_claim';
    let used = await consumeSetupIntent(this.#o.store, { purpose, stateHash, ...ctx(context) });
    if (!used.ok && used.reason === 'unknown') {
      purpose = 'login';
      used = await consumeSetupIntent(this.#o.store, { purpose, stateHash, ...ctx(context) });
    }
    if (!used.ok) {
      throw new SetupProblem(
        400,
        'oauth_state_invalid',
        'This sign-in link is not valid any more. Start again.',
        { reason: used.reason },
      );
    }

    const { origin, app } = await this.#originAndApp();
    const userToken = await this.#exchange(app.clientId, code, origin, used.pkceVerifier ?? '');
    const user = await this.#github(() => getUser(this.#o.github, userToken));
    const claimant: Claimant = {
      githubId: user.id,
      login: user.login,
      name: user.name,
      avatarUrl: user.avatarUrl,
    };

    if (purpose === 'login') {
      const owner = await readOwner(this.#o.store);
      if (owner === null || owner.githubId !== user.id) {
        await this.#audit('auth.login_refused', { login: user.login, github_id: user.id }, context);
        throw new SetupProblem(
          403,
          'not_owner',
          `@${user.login} is not the owner of this instance. MVP has a single operator.`,
        );
      }
      const sessionToken = randomBytes(32).toString('base64url');
      await signIn(this.#o.store, { claimant, sessionHash: sha256(sessionToken), ...ctx(context) });
      return { kind: 'session', sessionToken };
    }

    const installations = await this.#github(() =>
      listUserInstallations(this.#o.github, userToken),
    );
    const ours = installations.filter((installation) => installation.appId === app.appId);
    if (ours.length === 0) {
      throw new SetupProblem(
        403,
        'no_installation',
        `@${user.login} cannot see an installation of ${app.slug}. Install the App on the ` +
          'account or organization to review, then sign in again from setup.',
        { install_url: `${app.htmlUrl}/installations/new` },
      );
    }
    const nonce = randomBytes(32).toString('base64url');
    await createSetupIntent(this.#o.store, {
      purpose: 'owner_claim_confirm',
      stateHash: sha256(nonce),
      tokenId: used.tokenId,
      claimant,
    });
    return {
      kind: 'confirm',
      claimant,
      nonce,
      csrf: csrfFor(nonce),
      installations: ours.map((installation) => installation.account),
    };
  }

  /** Public `POST /api/auth/github/claim`: the operator confirms the identity shown. */
  async confirmClaim(
    nonce: string | undefined,
    body: unknown,
    context: AuthContext & { origin: string | undefined },
  ): Promise<{ sessionToken: string }> {
    await this.#requireOrigin(context.origin);
    if (nonce === undefined) {
      throw new SetupProblem(
        400,
        'claim_expired',
        'The claim timed out. Sign in again from setup.',
      );
    }
    const csrf = (body as Record<string, unknown> | null)?.['csrf'];
    if (typeof csrf !== 'string' || !sameText(csrf, csrfFor(nonce))) {
      throw new SetupProblem(
        403,
        'csrf_failed',
        'The form is not valid. Sign in again from setup.',
      );
    }
    const used = await consumeSetupIntent(this.#o.store, {
      purpose: 'owner_claim_confirm',
      stateHash: sha256(nonce),
      ...ctx(context),
    });
    if (!used.ok || used.claimant === null) {
      throw new SetupProblem(
        400,
        'claim_expired',
        'The claim timed out. Sign in again from setup.',
        {
          reason: used.ok ? 'no_claimant' : used.reason,
        },
      );
    }
    const app = await readGithubApp(this.#o.store);
    const sessionToken = randomBytes(32).toString('base64url');
    try {
      await claimInstance(this.#o.store, {
        claimant: used.claimant,
        sessionHash: sha256(sessionToken),
        orgLogin: app?.ownerLogin ?? used.claimant.login,
        userAgent: context.userAgent ?? null,
        ...ctx(context),
      });
    } catch (error) {
      if (error instanceof InstanceClaimedError) {
        throw new SetupProblem(409, 'instance_claimed', 'This instance already has an owner.');
      }
      throw error;
    }
    return { sessionToken };
  }

  async session(token: string | undefined): Promise<ActiveSession | null> {
    if (token === undefined || token.length > 128) return null;
    return useSession(this.#o.store, sha256(token));
  }

  /**
   * The signed-in owner, for the owner's routes (WP 1-16c): `not_signed_in` (401) without a live
   * session, `not_owner` (403) when the session is not the owner's. A form post (`form` given) also
   * needs the exact Origin and the session's CSRF token.
   */
  async requireOwner(
    token: string | undefined,
    form?: { body: unknown; origin: string | undefined },
  ): Promise<ActiveSession> {
    if (form !== undefined) await this.#requireOrigin(form.origin);
    const session = await this.session(token);
    if (session === null || token === undefined) {
      throw new SetupProblem(401, 'not_signed_in', 'Sign in first.');
    }
    const owner = await readOwner(this.#o.store);
    if (owner === null || owner.githubId !== session.user.githubId) {
      throw new SetupProblem(403, 'not_owner', 'Only the owner can do this.');
    }
    if (form !== undefined) {
      const csrf = (form.body as Record<string, unknown> | null)?.['csrf'];
      if (typeof csrf !== 'string' || !sameText(csrf, csrfFor(token))) {
        throw new SetupProblem(403, 'csrf_failed', 'The form is not valid; reload the page.');
      }
    }
    return session;
  }

  /** The CSRF token for a signed-in page's forms. */
  csrfForSession(token: string): string {
    return csrfFor(token);
  }

  /** Public `POST /api/auth/logout`. */
  async logout(
    token: string | undefined,
    body: unknown,
    context: AuthContext & { origin: string | undefined },
  ): Promise<void> {
    await this.#requireOrigin(context.origin);
    const session = await this.session(token);
    if (session === null || token === undefined) return;
    const csrf = (body as Record<string, unknown> | null)?.['csrf'];
    if (typeof csrf !== 'string' || !sameText(csrf, csrfFor(token))) {
      throw new SetupProblem(403, 'csrf_failed', 'The form is not valid; reload the page.');
    }
    await revokeSession(this.#o.store, {
      sessionId: session.sessionId,
      userId: session.user.userId,
      ...ctx(context),
    });
  }

  /** A bucket per client address, then one global bucket, for the public sign-in routes. */
  #limit(ip: string): void {
    const now = this.#now();
    const client = takeToken(
      this.#clients.get(ip) ?? createTokenBucket(CLIENT_BURST, 60_000, now),
      now,
    );
    this.#clients.delete(ip);
    if (this.#clients.size >= CLIENT_BUCKETS_MAX) {
      const oldest = this.#clients.keys().next();
      if (oldest.done !== true) this.#clients.delete(oldest.value);
    }
    this.#clients.set(ip, client.bucket);
    const global = client.taken ? takeToken(this.#callbacks, now) : null;
    if (global !== null) this.#callbacks = global.bucket;
    if (global === null || !global.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'Too many sign-in attempts; wait a minute.',
        {},
        60,
      );
    }
  }

  async #originAndApp() {
    const { origin } = await this.#o.origin.current();
    const app = await readGithubApp(this.#o.store);
    if (origin === null || app === null) {
      throw new SetupProblem(
        409,
        'setup_step_out_of_order',
        'Create the GitHub App first: the claim uses its OAuth client.',
      );
    }
    return { origin: origin.url, clientId: app.clientId, app };
  }

  async #exchange(
    clientId: string,
    code: string,
    origin: string,
    verifier: string,
  ): Promise<string> {
    const orgId = await instanceOrgId(this.#o.store);
    const sealed = await readAppSecret(this.#o.store, 'github_client_secret');
    const clientSecret = open(this.#o.masterKey, sealed, `${orgId}/github_client_secret`).toString(
      'utf8',
    );
    try {
      return await this.#github(() =>
        exchangeOAuthCode(this.#o.github, {
          clientId,
          clientSecret,
          code,
          redirectUri: `${origin}${OAUTH_CALLBACK_PATH}`,
          codeVerifier: verifier,
        }),
      );
    } catch (error) {
      if (error instanceof OAuthCodeError) {
        throw new SetupProblem(400, 'oauth_code_invalid', `${error.message} Start again.`);
      }
      throw error;
    }
  }

  async #github<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof GithubUnreachableError) {
        throw new SetupProblem(503, 'github_unreachable', `${error.message}. Try again.`);
      }
      if (error instanceof GithubApiError) {
        throw new SetupProblem(502, 'github_refused', error.message, {
          github_status: error.status,
        });
      }
      throw error;
    }
  }

  /** The exact stored origin; a missing or other Origin header is refused (CSRF). */
  async #requireOrigin(given: string | undefined): Promise<void> {
    const { origin } = await this.#o.origin.current();
    if (origin === null || given !== origin.url) {
      throw new SetupProblem(403, 'cross_origin', 'This request did not come from this instance.');
    }
  }

  async #audit(action: string, after: Record<string, string | number>, context: AuthContext) {
    const orgId = await instanceOrgId(this.#o.store);
    await appendAudit(this.#o.store.forOrg(orgId), {
      actorType: 'github_user',
      actorId: String(after['github_id'] ?? ''),
      action,
      after,
      ...ctx(context),
    });
  }
}

function ctx(context: SetupRequestContext) {
  return { ip: context.ip, requestId: context.requestId };
}

function newOAuthState() {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { state, verifier, challenge };
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** A CSRF token bound to a cookie's secret: only a page that knows the secret can make it. */
export function csrfFor(secret: string): string {
  return createHash('sha256').update(`jury-forge csrf v1\0${secret}`).digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
