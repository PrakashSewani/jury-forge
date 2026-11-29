// The GitHub half of `ready` after the owner claim (first-run-setup Stage 2; WP 1-16c):
//
// - **The installation.** The owner picks one of the App's installations; v1 keeps one active
//   `installations` row (data-model.md). It is never `installations[0]` (F-011): the caller passes
//   the id the owner chose, checked with GitHub. Choosing it again is a no-op; choosing another
//   while one is active is refused (`InstallationSelectedError`), since "change installation" is a
//   recovery path of its own. Audited `installation.selected`.
// - **The webhook check**, the instance setting `webhook_check`:
//   - `requested_at`: when the owner last asked GitHub to redeliver (audited
//     `webhook.self_test_requested`);
//   - `verified`: the last signed delivery that counted, with the `Host` it arrived on. A delivery
//     counts when none has yet for this host, or when it is the first after a request. Audited
//     `webhook.verified`;
//   - `front_proof`: the ADR-0036 check of the App's hook config, written by the caller after it
//     read `GET /app/hook/config`. Audited `origin.front_proof` when its outcome changes.
// Times are the database's clock.

import { acceptsBootstrapToken } from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import type { Json } from './db.generated.ts';
import { instanceOrgId } from './origin.ts';
import { type Actor, databaseNow, lockInstance, type RequestContext, stateIn } from './setup.ts';
import type { Store, TenantScope } from './store.ts';

export const WEBHOOK_CHECK_KEY = 'webhook_check';
export const GITHUB_BASE_URL = 'https://github.com';

export interface SelectedInstallation {
  id: string;
  externalId: number;
  accountLogin: string;
  accountType: 'user' | 'organization';
}

export class InstallationError extends Error {
  override name = 'InstallationError';
}

/** An installation is chosen before the claim: setup is not yet `claimed`. */
export class InstallationBeforeClaimError extends InstallationError {
  override name = 'InstallationBeforeClaimError';
}

/** Another installation is already the active one. */
export class InstallationSelectedError extends InstallationError {
  override name = 'InstallationSelectedError';
  readonly current: SelectedInstallation;
  constructor(current: SelectedInstallation) {
    super(`Installation ${current.externalId} (${current.accountLogin}) is already selected.`);
    this.current = current;
  }
}

export async function readActiveInstallation(store: Store): Promise<SelectedInstallation | null> {
  const orgId = await instanceOrgId(store);
  return activeIn(store.forOrg(orgId));
}

async function activeIn(scope: TenantScope): Promise<SelectedInstallation | null> {
  const row = await scope
    .selectFrom('installations')
    .select(['id', 'external_id', 'account_login', 'account_type'])
    .where('forge', '=', 'github')
    .where('status', '=', 'active')
    .orderBy('created_at')
    .limit(1)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    externalId: Number(row.external_id),
    accountLogin: row.account_login,
    accountType: row.account_type as 'user' | 'organization',
  };
}

export interface SelectInstallation extends RequestContext {
  externalId: number;
  accountLogin: string;
  accountType: 'user' | 'organization';
  actor: Actor;
}

/** Stores the owner's choice. Returns it, and whether this call changed anything. */
export async function selectInstallation(
  store: Store,
  input: SelectInstallation,
): Promise<{ installation: SelectedInstallation; changed: boolean }> {
  return store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const state = await stateIn(scope, false);
    if (acceptsBootstrapToken(state)) {
      throw new InstallationBeforeClaimError(`Setup is ${state}; claim the instance first.`);
    }
    const current = await activeIn(scope);
    if (current !== null) {
      if (current.externalId === input.externalId) return { installation: current, changed: false };
      throw new InstallationSelectedError(current);
    }
    const row = await scope
      .insertInto('installations', {
        forge: 'github',
        base_url: GITHUB_BASE_URL,
        external_id: input.externalId,
        account_login: input.accountLogin,
        account_type: input.accountType,
        status: 'active',
      })
      .onConflict((conflict) =>
        conflict.columns(['forge', 'base_url', 'external_id']).doUpdateSet({
          status: 'active',
          account_login: input.accountLogin,
          account_type: input.accountType,
          updated_at: new Date(),
        }),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    const installation: SelectedInstallation = {
      id: row.id,
      externalId: input.externalId,
      accountLogin: input.accountLogin,
      accountType: input.accountType,
    };
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'installation.selected',
      targetType: 'installation',
      targetId: row.id,
      after: {
        external_id: input.externalId,
        account: input.accountLogin,
        account_type: input.accountType,
      },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
    });
    return { installation, changed: true };
  });
}

// ---------------------------------------------------------------------------------------------
// The webhook check

export interface VerifiedDelivery {
  /** `X-GitHub-Delivery`. */
  guid: string;
  event: string;
  at: Date;
  /** The `Host` it arrived on: the origin's host at that moment (Host pinning). */
  host: string;
}

export interface FrontProof {
  checkedAt: Date;
  ok: boolean;
  /** Why it failed: `insecure_ssl`, `url_mismatch`, or `url_missing`; null when ok. */
  reason: string | null;
  /** The stored origin it was checked against. */
  origin: string;
}

export interface WebhookCheck {
  requestedAt: Date | null;
  verified: VerifiedDelivery | null;
  frontProof: FrontProof | null;
}

const EMPTY: WebhookCheck = { requestedAt: null, verified: null, frontProof: null };

export async function readWebhookCheck(store: Store): Promise<WebhookCheck> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('instance_settings')
    .select('value')
    .where('key', '=', WEBHOOK_CHECK_KEY)
    .executeTakeFirst();
  return row === undefined ? EMPTY : decode(row.value);
}

/** The owner asked GitHub to redeliver `guid`. Returns the request time. */
export async function recordWebhookRequest(
  store: Store,
  input: RequestContext & { deliveryGuid: string; actor: Actor },
): Promise<Date> {
  return updateCheck(store, async (scope, check, now) => {
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'webhook.self_test_requested',
      targetType: 'instance_setting',
      targetId: WEBHOOK_CHECK_KEY,
      after: { redelivered: input.deliveryGuid },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    return { next: { ...check, requestedAt: now }, result: now };
  });
}

/**
 * A delivery whose signature verified. Returns true when it counted (and was recorded): none had
 * counted for this host yet, or it is the first since the owner's last request.
 */
export async function recordVerifiedDelivery(
  store: Store,
  input: RequestContext & { guid: string; event: string; host: string },
): Promise<boolean> {
  const before = await readWebhookCheck(store);
  if (!counts(before, input.host)) return false;
  return updateCheck(store, async (scope, check, now) => {
    if (!counts(check, input.host)) return { next: null, result: false };
    await appendAudit(scope, {
      actorType: 'github',
      action: 'webhook.verified',
      targetType: 'instance_setting',
      targetId: WEBHOOK_CHECK_KEY,
      after: { delivery: input.guid, event: input.event, host: input.host },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    const verified = { guid: input.guid, event: input.event, at: now, host: input.host };
    return { next: { ...check, verified }, result: true };
  });
}

function counts(check: WebhookCheck, host: string): boolean {
  const { verified, requestedAt } = check;
  if (verified === null || verified.host !== host) return true;
  return requestedAt !== null && verified.at < requestedAt;
}

/** The ADR-0036 hook-config check. Audited when the outcome or the origin changes. */
export async function recordFrontProof(
  store: Store,
  input: { ok: boolean; reason: string | null; origin: string },
): Promise<FrontProof> {
  return updateCheck(store, async (scope, check, now) => {
    const proof: FrontProof = { checkedAt: now, ...input };
    const previous = check.frontProof;
    if (previous === null || previous.ok !== input.ok || previous.origin !== input.origin) {
      await appendAudit(scope, {
        actorType: 'system',
        action: 'origin.front_proof',
        targetType: 'instance_setting',
        targetId: WEBHOOK_CHECK_KEY,
        after: { ok: input.ok, reason: input.reason, origin: input.origin },
        at: now,
      });
    }
    return { next: { ...check, frontProof: proof }, result: proof };
  });
}

/** Read-modify-write of the setting under a row lock; `next: null` writes nothing. */
async function updateCheck<T>(
  store: Store,
  change: (
    scope: TenantScope,
    check: WebhookCheck,
    now: Date,
  ) => Promise<{ next: WebhookCheck | null; result: T }>,
): Promise<T> {
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const scope = tx.forOrg(orgId);
    await scope
      .insertInto('instance_settings', {
        key: WEBHOOK_CHECK_KEY,
        value: JSON.stringify(encode(EMPTY)),
      })
      .onConflict((conflict) => conflict.columns(['org_id', 'key']).doNothing())
      .execute();
    const row = await scope
      .selectFrom('instance_settings')
      .select(['value', 'version'])
      .where('key', '=', WEBHOOK_CHECK_KEY)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const now = await databaseNow(tx);
    const { next, result } = await change(scope, decode(row.value), now);
    if (next !== null) {
      await scope
        .update('instance_settings', {
          value: JSON.stringify(encode(next)),
          version: row.version + 1,
          updated_at: now,
        })
        .where('key', '=', WEBHOOK_CHECK_KEY)
        .execute();
    }
    return result;
  });
}

function encode(check: WebhookCheck): Json {
  return {
    requested_at: check.requestedAt?.toISOString() ?? null,
    verified:
      check.verified === null
        ? null
        : {
            guid: check.verified.guid,
            event: check.verified.event,
            at: check.verified.at.toISOString(),
            host: check.verified.host,
          },
    front_proof:
      check.frontProof === null
        ? null
        : {
            checked_at: check.frontProof.checkedAt.toISOString(),
            ok: check.frontProof.ok,
            reason: check.frontProof.reason,
            origin: check.frontProof.origin,
          },
  };
}

function decode(value: Json): WebhookCheck {
  const v = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as {
    requested_at?: unknown;
    verified?: { guid?: unknown; event?: unknown; at?: unknown; host?: unknown } | null;
    front_proof?: { checked_at?: unknown; ok?: unknown; reason?: unknown; origin?: unknown } | null;
  };
  const date = (x: unknown) => (typeof x === 'string' ? new Date(x) : null);
  const verified = v.verified ?? null;
  const proof = v.front_proof ?? null;
  const verifiedAt = date(verified?.at);
  const checkedAt = date(proof?.checked_at);
  return {
    requestedAt: date(v.requested_at),
    verified:
      verified !== null &&
      typeof verified.guid === 'string' &&
      typeof verified.event === 'string' &&
      typeof verified.host === 'string' &&
      verifiedAt !== null
        ? { guid: verified.guid, event: verified.event, at: verifiedAt, host: verified.host }
        : null,
    frontProof:
      proof !== null &&
      typeof proof.ok === 'boolean' &&
      typeof proof.origin === 'string' &&
      checkedAt !== null
        ? {
            checkedAt,
            ok: proof.ok,
            reason: typeof proof.reason === 'string' ? proof.reason : null,
            origin: proof.origin,
          }
        : null,
  };
}
