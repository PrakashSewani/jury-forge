// The pre-claim setup steps behind the bootstrap token (first-run-setup Stages 1 and 1.5;
// WP 1-15b). The HTTP layer is in http.ts; this module decides.
//
// - Every setup POST carries the token in its body until the owner claim disables it (owner
//   decision 2026-11-29). Before any comparison a request passes two in-memory token buckets: per
//   peer (the socket address: the setup listener has no proxy in front of it) and global. The pause
//   after 5 failures in 15 minutes is the store's, derived from the audit log.
// - The origin step: parse (DEP-08) → pre-save DNS check (`dns_unresolved`, `dns_private`) → write
//   with a compare-and-set and audit → invalidate the origin cache → report the post-save state.
//   With `PUBLIC_URL` set the URL is read-only and only the TLS mode is chosen; the DNS check is
//   then `doctor`'s (WP 1-17). Re-sending what is stored writes nothing (invariant 2). Once the
//   GitHub App exists, its manifest records the origin, so setup refuses to move it
//   (`setup_step_out_of_order`); moving it is the owner's action (ADR-0039, WP 1-16d).
// - The GitHub App step (Stage 2) is in github-app-step.ts and uses `authorize()`.

import {
  type ParseResult,
  parseSetupRequest,
  SetupOriginRequestSchema,
  SetupTokenRequestSchema,
} from '@jury-forge/contracts';
import { hashBootstrapToken } from '@jury-forge/crypto';
import {
  createTokenBucket,
  nextSetupStep,
  parseOrigin,
  type SetupState,
  type SetupStep,
  type TlsMode,
  type TokenBucket,
  takeToken,
} from '@jury-forge/domain';
import {
  OriginConflictError,
  readActiveInstallation,
  readGithubApp,
  readOriginSetting,
  readSetupState,
  readTokenStatus,
  readWebhookCheck,
  type Store,
  verifyBootstrapToken,
  writeOriginSetting,
} from '@jury-forge/store';
import { checkOriginDns, type DnsLookup } from './dns-check.ts';
import type { OriginReadiness, OriginState } from './origin-service.ts';

/** A refusal with a stable code (technical-approach §15), sent as problem details. */
export class SetupProblem extends Error {
  override name = 'SetupProblem';
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  /** Seconds, for `Retry-After`. */
  readonly retryAfter: number | null;
  constructor(
    status: number,
    code: string,
    detail: string,
    extra: Record<string, unknown> = {},
    retryAfter: number | null = null,
  ) {
    super(detail);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.retryAfter = retryAfter;
  }
}

export interface SetupOriginPort {
  current(): Promise<OriginState>;
  readiness(): Promise<OriginReadiness>;
  invalidate(): void;
}

export interface SetupRequestContext {
  /** The socket's peer address. */
  ip: string;
  requestId: string;
}

export interface SetupStatus {
  state: SetupState;
  next_step: SetupStep | null;
  origin: { url: string | null; frozen: boolean; tls_mode: TlsMode };
  origin_readiness: OriginReadiness | { state: 'error' };
  token: {
    status: 'live' | 'expired' | 'none';
    expires_at: string | null;
    paused_until: string | null;
  };
  github_app: { app_id: number; slug: string; html_url: string; install_url: string } | null;
}

export interface OriginStepResult {
  origin: string;
  tls_mode: TlsMode;
  frozen: boolean;
  changed: boolean;
  origin_readiness: OriginReadiness | { state: 'error' };
  next_step: SetupStep | null;
}

/** Per peer: 10 checked requests a minute. Global: 30 a minute. Before any token comparison. */
export const PEER_BURST = 10;
export const GLOBAL_BURST = 30;
export const LIMIT_PERIOD_MS = 60_000;
const MAX_PEERS = 1024;

export interface SetupServiceOptions {
  store: Store;
  origin: SetupOriginPort;
  dns: DnsLookup;
  now?: () => number;
  onReadinessError?: (error: unknown) => void;
  /** Called when a failure starts a pause: the "visible alert" of Stage 1. */
  onPause?: (until: Date) => void;
}

export class SetupService {
  readonly #store: Store;
  readonly #origin: SetupOriginPort;
  readonly #dns: DnsLookup;
  readonly #now: () => number;
  readonly #onReadinessError: (error: unknown) => void;
  readonly #onPause: (until: Date) => void;
  #global: TokenBucket;
  readonly #peers = new Map<string, TokenBucket>();

  constructor(options: SetupServiceOptions) {
    this.#store = options.store;
    this.#origin = options.origin;
    this.#dns = options.dns;
    this.#now = options.now ?? Date.now;
    this.#onReadinessError = options.onReadinessError ?? (() => {});
    this.#onPause = options.onPause ?? (() => {});
    this.#global = createTokenBucket(GLOBAL_BURST, LIMIT_PERIOD_MS, this.#now());
  }

  async status(): Promise<SetupStatus> {
    const [state, origin, token, app] = await Promise.all([
      readSetupState(this.#store),
      this.#origin.current(),
      readTokenStatus(this.#store),
      readGithubApp(this.#store),
    ]);
    return {
      state,
      next_step: await this.nextStep(state),
      origin: { url: origin.origin?.url ?? null, frozen: origin.frozen, tls_mode: origin.tlsMode },
      origin_readiness: await this.#readiness(),
      token: {
        status: token.token,
        expires_at: token.expiresAt?.toISOString() ?? null,
        paused_until: token.pausedUntil?.toISOString() ?? null,
      },
      github_app:
        app === null
          ? null
          : {
              app_id: app.appId,
              slug: app.slug,
              html_url: app.htmlUrl,
              install_url: `${app.htmlUrl}/installations/new`,
            },
    };
  }

  /** The next step, for a response after a step. */
  async nextStep(state: SetupState): Promise<SetupStep | null> {
    const [origin, app, installation, check] = await Promise.all([
      this.#origin.current(),
      readGithubApp(this.#store),
      readActiveInstallation(this.#store),
      readWebhookCheck(this.#store),
    ]);
    const host = origin.origin?.host ?? null;
    return nextSetupStep(state, {
      originSet: origin.origin !== null,
      appSet: app !== null,
      installationSet: installation !== null,
      webhookVerified: host !== null && check.verified?.host === host,
    });
  }

  /** `POST /setup/api/token`: checks the token; the first success activates it. */
  async activate(
    body: unknown,
    context: SetupRequestContext,
  ): Promise<{ state: SetupState; next_step: SetupStep | null }> {
    const request = parsed(parseSetupRequest(SetupTokenRequestSchema, body));
    const { state } = await this.authorize(request.token, context);
    return { state, next_step: await this.nextStep(state) };
  }

  /** `POST /setup/api/origin`: Stage 1.5. */
  async setOrigin(body: unknown, context: SetupRequestContext): Promise<OriginStepResult> {
    const request = parsed(parseSetupRequest(SetupOriginRequestSchema, body));
    const { state } = await this.authorize(request.token, context);
    const tokenActor = { type: 'bootstrap_token' };

    this.#origin.invalidate();
    const current = await this.#origin.current();
    let url: string;
    if (current.frozen && current.origin !== null) {
      url = current.origin.url;
      if (request.origin !== undefined) {
        const given = parseOrigin(request.origin);
        if (!given.ok || given.origin.url !== url) {
          throw new SetupProblem(
            409,
            'origin_frozen',
            'PUBLIC_URL sets the origin; change it in the environment and restart.',
            { origin: url },
          );
        }
      }
    } else {
      if (request.origin === undefined) {
        throw new SetupProblem(400, 'origin_required', 'Enter the origin, https://<host>.');
      }
      const given = parseOrigin(request.origin);
      if (!given.ok) {
        throw new SetupProblem(422, 'origin_invalid', 'The origin must be https://<host>.', {
          reason: given.reason,
        });
      }
      url = given.origin.url;
      await requirePublicName(given.origin.host, this.#dns);
    }

    const tlsMode: TlsMode = request.tls_front ? 'front' : 'caddy';
    const storedUrl = current.frozen ? null : url;
    const stored = await readOriginSetting(this.#store);
    if (stored !== null && stored.url !== null && stored.url !== storedUrl) {
      if ((await readGithubApp(this.#store)) !== null) {
        throw new SetupProblem(
          409,
          'setup_step_out_of_order',
          'The GitHub App records this origin. Changing it is an owner action after the claim.',
          { origin: stored.url },
        );
      }
    }
    const unchanged = stored !== null && stored.url === storedUrl && stored.tlsMode === tlsMode;
    if (!unchanged) {
      try {
        await writeOriginSetting(this.#store, {
          url: storedUrl,
          tlsMode,
          expectedVersion: stored?.version ?? null,
          actor: tokenActor,
          ip: context.ip,
          requestId: context.requestId,
        });
      } catch (error) {
        if (error instanceof OriginConflictError) {
          throw new SetupProblem(
            409,
            'setup_conflict',
            'Another request changed the origin; retry.',
          );
        }
        throw error;
      }
      this.#origin.invalidate();
    }
    return {
      origin: url,
      tls_mode: tlsMode,
      frozen: current.frozen,
      changed: !unchanged,
      origin_readiness: await this.#readiness(),
      next_step: await this.nextStep(state),
    };
  }

  async #readiness(): Promise<OriginReadiness | { state: 'error' }> {
    try {
      return await this.#origin.readiness();
    } catch (error) {
      this.#onReadinessError(error);
      return { state: 'error' };
    }
  }

  /**
   * Checks the bootstrap token behind every pre-claim POST: the limits, then the store's check.
   * Throws a SetupProblem on any refusal.
   */
  async authorize(
    token: string,
    context: SetupRequestContext,
  ): Promise<{ state: SetupState; tokenId: string }> {
    this.#limit(context.ip);
    const result = await verifyBootstrapToken(this.#store, {
      hash: hashBootstrapToken(token),
      ip: context.ip,
      requestId: context.requestId,
    });
    if (result.ok) return { state: result.state, tokenId: result.tokenId };
    switch (result.code) {
      case 'token_invalid':
        if (result.pausedUntil !== null) {
          this.#onPause(result.pausedUntil);
          throw new SetupProblem(
            401,
            'token_invalid',
            'The setup token is wrong. Too many failures: setup is paused.',
            { paused_until: result.pausedUntil.toISOString() },
            this.#secondsUntil(result.pausedUntil),
          );
        }
        throw new SetupProblem(401, 'token_invalid', 'The setup token is wrong.');
      case 'setup_paused':
        throw new SetupProblem(
          429,
          'setup_paused',
          'Too many wrong setup tokens; setup is paused.',
          { paused_until: result.pausedUntil.toISOString() },
          this.#secondsUntil(result.pausedUntil),
        );
      case 'token_unavailable':
        throw new SetupProblem(
          410,
          'token_unavailable',
          'No setup token is live. On the host, run `jury-forge setup token` for a new one.',
          { reason: result.reason },
        );
      case 'instance_claimed':
        throw new SetupProblem(
          409,
          'instance_claimed',
          'This instance has an owner. Sign in instead; recovery is `jury-forge create-admin`.',
        );
    }
  }

  #limit(ip: string): void {
    const now = this.#now();
    let peer = this.#peers.get(ip);
    if (peer === undefined) {
      if (this.#peers.size >= MAX_PEERS) {
        const oldest = this.#peers.keys().next().value as string;
        this.#peers.delete(oldest);
      }
      peer = createTokenBucket(PEER_BURST, LIMIT_PERIOD_MS, now);
    }
    const fromPeer = takeToken(peer, now);
    this.#peers.delete(ip);
    this.#peers.set(ip, fromPeer.bucket);
    if (!fromPeer.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'Too many setup requests; wait a minute.',
        {},
        60,
      );
    }
    const fromAll = takeToken(this.#global, now);
    this.#global = fromAll.bucket;
    if (!fromAll.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'Too many setup requests; wait a minute.',
        {},
        60,
      );
    }
  }

  #secondsUntil(when: Date): number {
    return Math.max(1, Math.ceil((when.getTime() - this.#now()) / 1000));
  }
}

/**
 * The pre-save DNS check of Stage 1.5, as a refusal: the name has an A or AAAA record
 * (`dns_unresolved`), none of them is private (`dns_private`), and the resolver answered
 * (`dns_error`, retry). Shared with the owner's origin move (WP 1-16d).
 */
export async function requirePublicName(host: string, dns: DnsLookup): Promise<void> {
  const result = await checkOriginDns(host, dns);
  if (result.ok) return;
  if (result.reason === 'dns_error') {
    throw new SetupProblem(503, 'dns_error', 'DNS did not answer; try again.', {
      detail: result.detail,
    });
  }
  if (result.reason === 'dns_unresolved') {
    throw new SetupProblem(
      422,
      'dns_unresolved',
      `Create an A or AAAA record for ${host} that points at this host.`,
    );
  }
  throw new SetupProblem(422, 'dns_private', `${host} resolves to an address that is not public.`, {
    addresses: result.addresses,
  });
}

export function parsed<T>(result: ParseResult<T>): T {
  if (result.ok) return result.value;
  throw new SetupProblem(400, 'invalid_body', result.problems.join('; '), {
    problems: result.problems,
  });
}
