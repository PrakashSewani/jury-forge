// The owner's origin move after the GitHub App exists (first-run-setup Stage 1.5 step 6; ADR-0039,
// amending ADR-0021; WP 1-16d). GitHub has no `PATCH /app`, so the move is split by what GitHub
// allows: the server moves the webhook URL by API, the owner pastes the new callback URL on GitHub.
//
// The order is chosen so that nothing is half moved:
// 1. the owner's session, its CSRF token, and a fresh re-authentication (the route; auth-service.ts);
// 2. `PUBLIC_URL` not freezing the origin, an App and a stored origin, the new origin parsed
//    (DEP-08) and different, and the Stage 1.5 DNS check;
// 3. the cap of 3 moves an hour, read from the audit (checked again under the lock in step 5);
// 4. `PATCH /app/hook/config` with the new webhook URL. If GitHub refuses, nothing is stored;
// 5. the database move in one transaction (origin write, cap, every session ended). If it fails
//    after step 4 changed GitHub, the webhook URL is put back (best effort, audited), and a failed
//    restore is reported as `hook_out_of_sync` with the URL to set by hand.
// Moves run one at a time in this process, so two moves cannot interleave their GitHub calls.
//
// The callback URL cannot be checked from here: GitHub shows its own `redirect_uri` error and never
// returns to the instance. The first sign-in on the new origin proves it, so a move stays "pending"
// until then (`pending()`), and the URL is in the confirmation and in the loopback setup state.

import { OriginMoveRequestSchema, parseSetupRequest } from '@jury-forge/contracts';
import type { MasterKey } from '@jury-forge/crypto';
import {
  appSettingsUrl,
  callbackUrl,
  originMoveCap,
  parseOrigin,
  type TlsMode,
  webhookUrl,
} from '@jury-forge/domain';
import {
  type ActiveSession,
  auditHookUrl,
  moveOrigin,
  OriginConflictError,
  OriginMoveLimitError,
  readGithubApp,
  readOriginMoveTimes,
  readOriginSetting,
  readPendingOriginMove,
  type Store,
} from '@jury-forge/store';
import type { DnsLookup } from './dns-check.ts';
import { appJwt } from './github-app-jwt.ts';
import {
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  setHookUrl,
} from './github-client.ts';
import type { OriginState } from './origin-service.ts';
import {
  parsed,
  requirePublicName,
  SetupProblem,
  type SetupRequestContext,
} from './setup-service.ts';

export interface OriginMoveOptions {
  store: Store;
  origin: { current(): Promise<OriginState>; invalidate(): void };
  github: GithubTransport;
  masterKey: MasterKey;
  dns: DnsLookup;
  now?: () => number;
  /** Called when the webhook URL could not be put back after a failed move. */
  onOutOfSync?: (detail: { webhookUrl: string }) => void;
}

/** What the owner needs to finish a move: the URLs to set on GitHub. */
export interface MoveSteps {
  /** The origin the instance moved to. */
  origin: string;
  webhook_url: string;
  callback_url: string;
  /** The App's settings page on GitHub, where the callback URL is replaced. */
  github_settings_url: string;
}

export interface OriginMoveResult extends MoveSteps {
  previous_origin: string;
  tls_mode: TlsMode;
  sessions_ended: number;
}

export interface PendingMoveView extends MoveSteps {
  moved_at: string;
}

export class OriginMover {
  readonly #o: OriginMoveOptions;
  readonly #now: () => number;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(options: OriginMoveOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  /** `POST /api/setup/origin/move`. The caller has checked the owner and the fresh re-auth. */
  move(
    body: unknown,
    session: Pick<ActiveSession, 'user'>,
    context: SetupRequestContext,
  ): Promise<OriginMoveResult> {
    const run = this.#chain.then(() => this.#move(body, session, context));
    this.#chain = run.catch(() => {});
    return run;
  }

  async #move(
    body: unknown,
    session: Pick<ActiveSession, 'user'>,
    context: SetupRequestContext,
  ): Promise<OriginMoveResult> {
    const { store, origin, github } = this.#o;
    const request = parsed(parseSetupRequest(OriginMoveRequestSchema, body));
    const userId = session.user.userId;

    origin.invalidate();
    const current = await origin.current();
    if (current.frozen) {
      throw new SetupProblem(
        409,
        'origin_frozen',
        'PUBLIC_URL sets the origin; change it in the environment and restart.',
        { origin: current.origin?.url ?? null },
      );
    }
    const app = await readGithubApp(store);
    const stored = await readOriginSetting(store);
    if (app === null || stored === null || stored.url === null) {
      throw new SetupProblem(
        409,
        'setup_step_out_of_order',
        'There is no GitHub App and origin to move yet; finish setup first.',
      );
    }
    const given = parseOrigin(request.origin);
    if (!given.ok) {
      throw new SetupProblem(422, 'origin_invalid', 'The origin must be https://<host>.', {
        reason: given.reason,
      });
    }
    const target = given.origin.url;
    if (target === stored.url) {
      throw new SetupProblem(
        409,
        'origin_unchanged',
        'That is already the origin. Moving it to another host is the only move; changing only the TLS mode is not built.',
        { origin: stored.url },
      );
    }
    await requirePublicName(given.origin.host, this.#o.dns);

    const earlier = await readOriginMoveTimes(store);
    const cap = originMoveCap(earlier.times, earlier.now);
    if (!cap.allowed) throw limited(new Date(cap.retryAt), earlier.now);

    const tlsMode: TlsMode = request.tls_front ? 'front' : 'caddy';
    const ctx = { ip: context.ip, requestId: context.requestId };
    const oldHook = webhookUrl(stored.url);
    const newHook = webhookUrl(target);

    await githubCall(async () =>
      setHookUrl(github, await appJwt(store, this.#o.masterKey, app, this.#now()), newHook),
    );
    await auditHookUrl(store, {
      action: 'github_app.hook_url_changed',
      from: oldHook,
      to: newHook,
      userId,
      ...ctx,
    });

    let moved: Awaited<ReturnType<typeof moveOrigin>>;
    try {
      moved = await moveOrigin(store, {
        url: target,
        tlsMode,
        expectedVersion: stored.version,
        userId,
        ...ctx,
      });
    } catch (error) {
      await this.#restoreHook(app, oldHook, newHook, userId, ctx);
      if (error instanceof OriginConflictError) {
        throw new SetupProblem(
          409,
          'setup_conflict',
          'Another request changed the origin; nothing moved. Retry.',
        );
      }
      if (error instanceof OriginMoveLimitError) {
        throw limited(error.retryAt, this.#now());
      }
      throw error;
    }
    origin.invalidate();
    return {
      ...steps(app, target),
      previous_origin: stored.url,
      tls_mode: tlsMode,
      sessions_ended: moved.sessionsRevoked,
    };
  }

  /** Puts the webhook URL back after a move that failed once GitHub had the new URL. */
  async #restoreHook(
    app: NonNullable<Awaited<ReturnType<typeof readGithubApp>>>,
    oldHook: string,
    newHook: string,
    userId: string,
    ctx: { ip: string; requestId: string },
  ): Promise<void> {
    try {
      await setHookUrl(
        this.#o.github,
        await appJwt(this.#o.store, this.#o.masterKey, app, this.#now()),
        oldHook,
      );
      await auditHookUrl(this.#o.store, {
        action: 'github_app.hook_url_restored',
        from: newHook,
        to: oldHook,
        userId,
        ...ctx,
      });
    } catch {
      this.#o.onOutOfSync?.({ webhookUrl: oldHook });
      throw new SetupProblem(
        502,
        'hook_out_of_sync',
        `The move failed after GitHub took the new webhook URL, and putting it back failed too. Set the App's webhook URL to ${oldHook} on GitHub.`,
        { webhook_url: oldHook },
      );
    }
  }

  /**
   * The latest move that no sign-in has followed (the callback URL is still to be pasted, or its
   * paste is not yet proved), or null.
   */
  async pending(): Promise<PendingMoveView | null> {
    const [pending, app] = await Promise.all([
      readPendingOriginMove(this.#o.store),
      readGithubApp(this.#o.store),
    ]);
    if (pending === null || app === null) return null;
    return { ...steps(app, pending.origin), moved_at: pending.movedAt.toISOString() };
  }
}

function steps(
  app: { slug: string; ownerLogin: string; ownerType: 'user' | 'organization' },
  origin: string,
): MoveSteps {
  return {
    origin,
    webhook_url: webhookUrl(origin),
    callback_url: callbackUrl(origin),
    github_settings_url: appSettingsUrl(app),
  };
}

function limited(retryAt: Date, now: number): SetupProblem {
  const seconds = Math.max(1, Math.ceil((retryAt.getTime() - now) / 1000));
  return new SetupProblem(
    429,
    'origin_move_limited',
    'The origin can move at most 3 times an hour.',
    { retry_at: retryAt.toISOString() },
    seconds,
  );
}

async function githubCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof GithubUnreachableError) {
      throw new SetupProblem(
        503,
        'github_unreachable',
        `${error.message}. Nothing moved; try again.`,
      );
    }
    if (error instanceof GithubApiError) {
      throw new SetupProblem(502, 'github_refused', `${error.message} Nothing moved.`, {
        github_status: error.status,
      });
    }
    throw error;
  }
}
