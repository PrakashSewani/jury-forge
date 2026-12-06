// The GitHub steps after the owner claim (first-run-setup Stage 2; ADR-0036; WP 1-16c). They gate
// `ready`, not the claim, and run on the main server for the signed-in owner.
//
// - **Installation selection:** the App's installations come from `GET /app/installations` (App
//   JWT). The owner picks one; the server reads it back from GitHub before storing it, so the id is
//   one GitHub has for this App, not suspended. Never `installations[0]` (F-011).
// - **The webhook receiver** (`POST /api/webhooks/github`) is minimal until ingest (WP 1-23; owner
//   decision 2026-11-29): it checks `X-Hub-Signature-256` over the raw body and records that a
//   signed delivery arrived on this origin. It answers 202 and processes nothing else yet.
// - **The self-test:** GitHub has no ping for an App's webhook, so the owner asks GitHub to
//   redeliver the newest delivery (`POST /app/hook/deliveries/{id}/attempts`). The next signed
//   delivery to arrive passes it (`webhook verified · <delivery id>`).
// - **The `front` proof (ADR-0036):** in `front` mode, once a signed delivery has arrived on this
//   origin, `GET /app/hook/config` must show `insecure_ssl` = 0 and the webhook URL on this
//   origin. The status read runs it; a failure is re-checked at most every 30 s.

import { type MasterKey, open, webhookSignatureValid } from '@jury-forge/crypto';
import {
  checkFrontHookConfig,
  createTokenBucket,
  type TokenBucket,
  takeToken,
  WEBHOOK_PATH,
} from '@jury-forge/domain';
import {
  type FrontProof,
  InstallationBeforeClaimError,
  InstallationSelectedError,
  instanceOrgId,
  readActiveInstallation,
  readAppSecret,
  readGithubApp,
  readWebhookCheck,
  recordFrontProof,
  recordVerifiedDelivery,
  recordWebhookRequest,
  type SelectedInstallation,
  type Store,
  selectInstallation,
} from '@jury-forge/store';
import { appJwt } from './github-app-jwt.ts';
import {
  type AppInstallation,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getAppInstallation,
  getHookConfig,
  listAppInstallations,
  listHookDeliveries,
  redeliverHookDelivery,
} from './github-client.ts';
import type { OriginState } from './origin-service.ts';
import { SetupProblem, type SetupRequestContext } from './setup-service.ts';
import type { WebhookIngest } from './webhook-ingest.ts';

/** Self-test requests a minute, across the instance (each is two GitHub calls). */
export const SELF_TEST_BURST = 3;
/** A failed `front` proof is checked again after this long. */
export const FRONT_RECHECK_MS = 30_000;
/** How long the opened webhook secret is reused before it is read and opened again. */
export const WEBHOOK_SECRET_TTL_MS = 60_000;
/** GitHub caps payloads at 25 MB (deployment.md §4 C1). */
export const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;

export interface InstallationView {
  id: number;
  account: string;
  account_type: 'user' | 'organization';
  repository_selection: 'all' | 'selected';
  suspended: boolean;
}

/** The stored choice: what the `installations` row holds. */
export interface SelectedView {
  id: number;
  account: string;
  account_type: 'user' | 'organization';
}

export interface WebhookStatus {
  webhook_url: string | null;
  verified: { delivery: string; event: string; at: string } | null;
  requested_at: string | null;
  tls_mode: 'caddy' | 'front';
  /** In `front` mode only: the ADR-0036 hook-config check for this origin. */
  front_proof: { ok: boolean; reason: string | null; checked_at: string } | null;
}

export interface GithubSetupOptions {
  store: Store;
  origin: { current(): Promise<OriginState> };
  github: GithubTransport;
  masterKey: MasterKey;
  /** Keeps and queues each verified delivery (WP 1-23); without it a delivery is only counted. */
  ingest?: Pick<WebhookIngest, 'accept'>;
  now?: () => number;
}

export interface OwnerContext extends SetupRequestContext {
  /** The signed-in owner's user id, for the audit. */
  userId: string;
}

export class GithubSetup {
  readonly #o: GithubSetupOptions;
  readonly #now: () => number;
  #selfTests: TokenBucket;
  #secret: { value: Buffer; at: number } | null = null;

  constructor(options: GithubSetupOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#selfTests = createTokenBucket(SELF_TEST_BURST, 60_000, this.#now());
  }

  /** `GET /api/setup/installations`: the stored choice and, until one is stored, the list. */
  async installations(): Promise<{
    selected: SelectedView | null;
    installations: InstallationView[];
    install_url: string;
  }> {
    const app = await this.#app();
    const selected = await readActiveInstallation(this.#o.store);
    const list =
      selected === null
        ? await this.#github(async () => listAppInstallations(this.#o.github, await this.#jwt()))
        : [];
    return {
      selected: selected === null ? null : storedView(selected),
      installations: list.filter((i) => i.appId === app.appId).map(view),
      install_url: `${app.htmlUrl}/installations/new`,
    };
  }

  /** `POST /api/setup/installation`: the owner's choice, read back from GitHub, then stored. */
  async selectInstallation(body: unknown, context: OwnerContext): Promise<SelectedView> {
    const raw = (body as Record<string, unknown> | null)?.['installation_id'];
    const id =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d{1,15}$/.test(raw)
          ? Number(raw)
          : Number.NaN;
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new SetupProblem(400, 'invalid_request', 'Choose one of the listed installations.');
    }
    const app = await this.#app();
    const found = await this.#github(async () =>
      getAppInstallation(this.#o.github, await this.#jwt(), id),
    );
    if (found === null || found.appId !== app.appId) {
      throw new SetupProblem(
        404,
        'installation_not_found',
        `GitHub has no installation ${id} of ${app.slug}.`,
      );
    }
    if (found.suspended) {
      throw new SetupProblem(
        409,
        'installation_suspended',
        `The installation on ${found.account.login} is suspended on GitHub; unsuspend it first.`,
      );
    }
    try {
      const { installation } = await selectInstallation(this.#o.store, {
        externalId: found.id,
        accountLogin: found.account.login,
        accountType: found.account.type,
        actor: { type: 'user', id: context.userId },
        ip: context.ip,
        requestId: context.requestId,
      });
      return storedView(installation);
    } catch (error) {
      if (error instanceof InstallationSelectedError) {
        throw new SetupProblem(
          409,
          'installation_selected',
          `${error.message} Changing it is not built yet.`,
          { selected: storedView(error.current) },
        );
      }
      if (error instanceof InstallationBeforeClaimError) {
        throw new SetupProblem(409, 'setup_step_out_of_order', 'Claim the instance first.');
      }
      throw error;
    }
  }

  /** `POST /api/setup/webhook-test`: GitHub redelivers its newest delivery to this origin. */
  async requestWebhookTest(
    context: OwnerContext,
  ): Promise<{ requested_at: string; redelivered: string }> {
    await this.#app();
    const taken = takeToken(this.#selfTests, this.#now());
    this.#selfTests = taken.bucket;
    if (!taken.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'The webhook test was just requested; wait a minute.',
        {},
        60,
      );
    }
    const jwt = await this.#jwt();
    const deliveries = await this.#github(() => listHookDeliveries(this.#o.github, jwt));
    const newest = deliveries[0];
    if (newest === undefined) {
      throw new SetupProblem(
        409,
        'no_deliveries',
        'GitHub has not sent this App a webhook yet. Install the App on an account (that sends one), then test again.',
      );
    }
    await this.#github(() => redeliverHookDelivery(this.#o.github, jwt, newest.id));
    const requestedAt = await recordWebhookRequest(this.#o.store, {
      deliveryGuid: newest.guid,
      actor: { type: 'user', id: context.userId },
      ip: context.ip,
      requestId: context.requestId,
    });
    return { requested_at: requestedAt.toISOString(), redelivered: newest.guid };
  }

  /** `GET /api/setup/webhook-test`: what has been verified on this origin, and the `front` proof. */
  async webhookStatus(): Promise<WebhookStatus> {
    const { origin, tlsMode } = await this.#o.origin.current();
    let check = await readWebhookCheck(this.#o.store);
    const verified =
      origin !== null && check.verified?.host === origin.host ? check.verified : null;
    let proof: FrontProof | null =
      check.frontProof?.origin === origin?.url ? check.frontProof : null;
    if (tlsMode === 'front' && origin !== null && verified !== null && this.#proofStale(proof)) {
      const app = await readGithubApp(this.#o.store);
      if (app !== null) {
        const config = await this.#github(async () =>
          getHookConfig(this.#o.github, await this.#jwt()),
        );
        const result = checkFrontHookConfig(config, origin.url);
        proof = await recordFrontProof(this.#o.store, {
          ok: result.ok,
          reason: result.ok ? null : result.reason,
          origin: origin.url,
        });
        check = { ...check, frontProof: proof };
      }
    }
    return {
      webhook_url: origin === null ? null : `${origin.url}${WEBHOOK_PATH}`,
      verified:
        verified === null
          ? null
          : { delivery: verified.guid, event: verified.event, at: verified.at.toISOString() },
      requested_at: check.requestedAt?.toISOString() ?? null,
      tls_mode: tlsMode,
      front_proof:
        tlsMode !== 'front' || proof === null
          ? null
          : { ok: proof.ok, reason: proof.reason, checked_at: proof.checkedAt.toISOString() },
    };
  }

  /**
   * `POST /api/webhooks/github`. The caller has pinned `Host` to the origin. Returns whether the
   * delivery counted for the self-test; throws `signature_invalid` for anything unsigned.
   */
  async receiveWebhook(
    raw: Buffer,
    headers: {
      signature: string | undefined;
      delivery: string | undefined;
      event: string | undefined;
      host: string;
    },
    context: SetupRequestContext,
  ): Promise<{ counted: boolean; duplicate: boolean; ignored: string | null }> {
    const secret = await this.#webhookSecret();
    if (secret === null) {
      throw new SetupProblem(503, 'github_app_unset', 'This instance has no GitHub App yet.');
    }
    if (!webhookSignatureValid(secret, raw, headers.signature)) {
      throw new SetupProblem(401, 'signature_invalid', 'The webhook signature does not verify.');
    }
    const guid = headers.delivery?.trim() ?? '';
    const event = headers.event?.trim() ?? '';
    if (!/^[A-Za-z0-9-]{1,64}$/.test(guid) || !/^[a-z_]{1,64}$/.test(event)) {
      throw new SetupProblem(
        400,
        'invalid_request',
        'X-GitHub-Delivery or X-GitHub-Event is missing.',
      );
    }
    const counted = await recordVerifiedDelivery(this.#o.store, {
      guid,
      event,
      host: headers.host,
      ip: context.ip,
      requestId: context.requestId,
    });
    const outcome = await this.#o.ingest?.accept(
      raw,
      { deliveryId: guid, event },
      { ip: context.ip, requestId: context.requestId },
    );
    return { counted, duplicate: outcome?.duplicate ?? false, ignored: outcome?.ignored ?? null };
  }

  #proofStale(proof: FrontProof | null): boolean {
    if (proof === null) return true;
    return !proof.ok && this.#now() - proof.checkedAt.getTime() >= FRONT_RECHECK_MS;
  }

  async #app() {
    const app = await readGithubApp(this.#o.store);
    if (app === null) {
      throw new SetupProblem(409, 'setup_step_out_of_order', 'Create the GitHub App first.');
    }
    return app;
  }

  async #jwt(): Promise<string> {
    return appJwt(this.#o.store, this.#o.masterKey, await this.#app(), this.#now());
  }

  async #webhookSecret(): Promise<Buffer | null> {
    const now = this.#now();
    if (this.#secret !== null && now - this.#secret.at < WEBHOOK_SECRET_TTL_MS)
      return this.#secret.value;
    if ((await readGithubApp(this.#o.store)) === null) return null;
    const orgId = await instanceOrgId(this.#o.store);
    const sealed = await readAppSecret(this.#o.store, 'github_webhook_secret');
    const value = open(this.#o.masterKey, sealed, `${orgId}/github_webhook_secret`);
    this.#secret = { value, at: now };
    return value;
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
}

function view(installation: AppInstallation): InstallationView {
  return {
    id: installation.id,
    account: installation.account.login,
    account_type: installation.account.type,
    repository_selection: installation.repositorySelection,
    suspended: installation.suspended,
  };
}

function storedView(installation: SelectedInstallation): SelectedView {
  return {
    id: installation.externalId,
    account: installation.accountLogin,
    account_type: installation.accountType,
  };
}
