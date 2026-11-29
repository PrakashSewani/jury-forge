// The setup state and the bootstrap token (first-run-setup "State model" and Stage 1; WP 1-15b).
//
// - The state is one `instance_settings` row under the instance org, key `setup_state`. No row
//   means `uninitialized`. Every transition is a compare-and-set on the state the caller read
//   (invariant 1), checked against the domain's transition table, and audited as
//   `setup.state_changed` in the same transaction.
// - The token is a `bootstrap_tokens` row holding only the SHA-256 (migration 0008). Issuing and
//   checking run in a transaction that locks the instance org row, so two requests or a request
//   and `setup token` are serialised, and the failure count that decides the pause is exact.
// - Every attempt is audited without token material: `setup.token_accepted`, `setup.token_failed`,
//   `setup.token_refused` (paused, none live, expired), and `setup.token_after_claim`. The pause
//   (owner decision 2026-11-29) is derived from those rows; see `tokenLockout` in `domain`.
// - Times come from the database's clock (`now()`), so app and CLI processes agree.

import { timingSafeEqual } from 'node:crypto';
import {
  acceptsBootstrapToken,
  canTransition,
  failureStartsPause,
  isSetupState,
  PAUSE_WINDOW_MS,
  type SetupState,
  type TokenEvent,
  tokenLockout,
} from '@jury-forge/domain';
import { sql } from 'kysely';
import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import { executorOf, type Store, type TenantScope } from './store.ts';

export const SETUP_STATE_KEY = 'setup_state';

export interface Actor {
  type: string;
  id?: string | null;
}

export interface RequestContext {
  ip?: string | null;
  requestId?: string | null;
}

export class SetupStateError extends Error {
  override name = 'SetupStateError';
}

/** The state is not the one the caller expected: `setup_step_out_of_order`. */
export class SetupStepOutOfOrderError extends SetupStateError {
  override name = 'SetupStepOutOfOrderError';
  readonly current: SetupState;
  constructor(current: SetupState, from: SetupState, to: SetupState) {
    super(`Setup is ${current}; the move ${from} -> ${to} is out of order.`);
    this.current = current;
  }
}

/** The bootstrap token cannot be issued or used: the owner has claimed the instance. */
export class InstanceClaimedError extends SetupStateError {
  override name = 'InstanceClaimedError';
}

export async function readSetupState(store: Store): Promise<SetupState> {
  const orgId = await instanceOrgId(store);
  return stateIn(store.forOrg(orgId), false);
}

export interface Transition extends RequestContext {
  from: SetupState;
  to: SetupState;
  actor: Actor;
  /** The setup step that caused the move, for the audit row. */
  step: string;
  /** The audit row's time; defaults to the transaction's start. */
  at?: Date | null;
}

/** Moves the state with a compare-and-set on `from`. Throws SetupStepOutOfOrderError otherwise. */
export async function transitionSetupState(store: Store, transition: Transition): Promise<void> {
  await store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    await transitionIn(tx.forOrg(orgId), transition);
  });
}

/** @internal The setup state inside a scope (no row: `uninitialized`). */
export async function stateIn(scope: TenantScope, forUpdate: boolean): Promise<SetupState> {
  return (await stateRow(scope, forUpdate)).state;
}

/** The state and the row's version; no row is `uninitialized` with version null. */
async function stateRow(
  scope: TenantScope,
  forUpdate: boolean,
): Promise<{ state: SetupState; version: number | null }> {
  let query = scope
    .selectFrom('instance_settings')
    .select(['value', 'version'])
    .where('key', '=', SETUP_STATE_KEY);
  if (forUpdate) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (row === undefined) return { state: 'uninitialized', version: null };
  const state = (row.value as { state?: unknown } | null)?.state;
  if (!isSetupState(state)) throw new SetupStateError('The stored setup state is not valid.');
  return { state, version: row.version };
}

/** @internal A state move inside the caller's transaction, which holds the instance lock. */
export async function transitionIn(scope: TenantScope, transition: Transition): Promise<void> {
  const { from, to } = transition;
  if (!canTransition(from, to)) throw new SetupStepOutOfOrderError(from, from, to);
  const { state: current, version } = await stateRow(scope, true);
  if (current !== from) throw new SetupStepOutOfOrderError(current, from, to);
  const value = JSON.stringify({ state: to });
  if (version === null) {
    // No row yet. The caller holds the org lock, so a concurrent first move waits and then sees
    // the row; a conflict here would be a writer that skipped the lock, and it fails loudly.
    await scope.insertInto('instance_settings', { key: SETUP_STATE_KEY, value }).execute();
  } else {
    await scope
      .update('instance_settings', {
        value,
        version: version + 1,
        updated_at: new Date(),
      })
      .where('key', '=', SETUP_STATE_KEY)
      .where('version', '=', version)
      .execute();
  }
  await appendAudit(scope, {
    actorType: transition.actor.type,
    actorId: transition.actor.id ?? null,
    action: 'setup.state_changed',
    targetType: 'instance_setting',
    targetId: SETUP_STATE_KEY,
    before: { state: from },
    after: { state: to, step: transition.step },
    ip: transition.ip ?? null,
    requestId: transition.requestId ?? null,
    at: transition.at ?? null,
  });
}

/** @internal Locks the instance org row for the rest of the transaction and returns its owner. */
export async function lockInstance(
  tx: Store,
): Promise<{ orgId: string; ownerUserId: string | null }> {
  const orgId = await instanceOrgId(tx);
  const row = await tx.instance
    .selectFrom('orgs')
    .select('owner_user_id')
    .where('id', '=', orgId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  return { orgId, ownerUserId: row.owner_user_id };
}

/**
 * The database's wall clock at this moment. Not `now()`, which is the transaction's start: a
 * transaction that waited for the instance lock would then see rows committed while it waited as
 * being from the future (found by the concurrent-guess test).
 */
export async function databaseNow(tx: Store): Promise<Date> {
  const result = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(executorOf(tx));
  return (result.rows[0] as { now: Date }).now;
}

interface LiveToken {
  id: string;
  tokenHash: Buffer;
  expiresAt: Date;
  attempts: number;
}

async function liveToken(scope: TenantScope): Promise<LiveToken | null> {
  const row = await scope
    .selectFrom('bootstrap_tokens')
    .select(['id', 'token_hash', 'expires_at', 'attempts'])
    .where('disabled_at', 'is', null)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    attempts: row.attempts,
  };
}

// ---------------------------------------------------------------------------------------------
// Issuing

export type IssueReason = 'boot' | 'rotated';

export interface IssueOptions extends RequestContext {
  /** SHA-256 of the new token. The caller shows the token itself once and keeps no copy. */
  hash: Buffer;
  ttlMs: number;
  actor: Actor;
  /**
   * `boot`: issue only when no live, unexpired token exists (owner decision 2026-11-29).
   * `rotated`: disable the live token, if any, and issue a new one (`setup token`).
   */
  reason: IssueReason;
}

export type IssueResult =
  | { issued: true; tokenId: string; expiresAt: Date }
  | { issued: false; tokenId: string; expiresAt: Date };

/** Issues a bootstrap token. Throws InstanceClaimedError once the owner has claimed. */
export async function issueBootstrapToken(
  store: Store,
  options: IssueOptions,
): Promise<IssueResult> {
  if (options.hash.length !== 32) throw new SetupStateError('A token hash is 32 bytes.');
  if (!Number.isInteger(options.ttlMs) || options.ttlMs <= 0) {
    throw new SetupStateError('ttlMs must be a positive integer.');
  }
  return store.transaction(async (tx) => {
    const { orgId, ownerUserId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const state = await stateIn(scope, false);
    if (ownerUserId !== null || !acceptsBootstrapToken(state)) {
      throw new InstanceClaimedError('The instance is claimed; the bootstrap token is closed.');
    }
    const now = await databaseNow(tx);
    const live = await liveToken(scope);
    const expired = live !== null && live.expiresAt <= now;
    if (live !== null && !expired && options.reason === 'boot') {
      return { issued: false, tokenId: live.id, expiresAt: live.expiresAt };
    }
    if (live !== null) {
      await scope
        .update('bootstrap_tokens', {
          disabled_at: now,
          disabled_reason: expired ? 'expired' : 'rotated',
        })
        .where('id', '=', live.id)
        .execute();
    }
    const expiresAt = new Date(now.getTime() + options.ttlMs);
    const row = await scope
      .insertInto('bootstrap_tokens', {
        token_hash: options.hash,
        created_at: now,
        expires_at: expiresAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await appendAudit(scope, {
      actorType: options.actor.type,
      actorId: options.actor.id ?? null,
      action: options.reason === 'rotated' ? 'setup.token_rotated' : 'setup.token_issued',
      targetType: 'bootstrap_token',
      targetId: row.id,
      before:
        live === null
          ? null
          : { token_id: live.id, disabled_reason: expired ? 'expired' : 'rotated' },
      after: { token_id: row.id, expires_at: expiresAt.toISOString() },
      ip: options.ip ?? null,
      requestId: options.requestId ?? null,
    });
    return { issued: true, tokenId: row.id, expiresAt };
  });
}

// ---------------------------------------------------------------------------------------------
// Checking

export interface VerifyOptions extends RequestContext {
  /** SHA-256 of the submitted value, or null when the value could not be a token (too long). */
  hash: Buffer | null;
}

export type VerifyResult =
  | { ok: true; tokenId: string; state: SetupState }
  | { ok: false; code: 'token_invalid'; pausedUntil: Date | null }
  | { ok: false; code: 'setup_paused'; pausedUntil: Date }
  | { ok: false; code: 'token_unavailable'; reason: 'none' | 'expired' }
  | { ok: false; code: 'instance_claimed' };

const TOKEN_EVENTS = ['setup.token_failed', 'setup.token_paused'] as const;

/**
 * Checks a submitted token. On success the state moves `uninitialized -> bootstrapping` (the token
 * is activated). A refusal is returned, not thrown, so its audit row commits.
 */
export async function verifyBootstrapToken(
  store: Store,
  options: VerifyOptions,
): Promise<VerifyResult> {
  return store.transaction(async (tx) => {
    const { orgId, ownerUserId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    let now: Date | null = null;
    // Rows written under the lock carry the clock read under the lock, so the pause that the next
    // request derives from them is the same one this request reports.
    const audit = (action: string, targetId: string | null, after: Record<string, string>) =>
      appendAudit(scope, {
        actorType: 'bootstrap_token',
        action,
        targetType: 'bootstrap_token',
        targetId,
        after,
        ip: options.ip ?? null,
        requestId: options.requestId ?? null,
        at: now,
      });

    const state = await stateIn(scope, true);
    if (ownerUserId !== null || !acceptsBootstrapToken(state)) {
      await audit('setup.token_after_claim', null, { state });
      return { ok: false, code: 'instance_claimed' };
    }

    now = await databaseNow(tx);
    const lockout = tokenLockout(await tokenEvents(scope, now), now.getTime());
    if (lockout.pausedUntil !== null) {
      const pausedUntil = new Date(lockout.pausedUntil);
      await audit('setup.token_refused', null, {
        reason: 'paused',
        paused_until: pausedUntil.toISOString(),
      });
      return { ok: false, code: 'setup_paused', pausedUntil };
    }

    const live = await liveToken(scope);
    if (live === null || live.expiresAt <= now) {
      const reason = live === null ? 'none' : 'expired';
      await audit('setup.token_refused', live?.id ?? null, { reason });
      return { ok: false, code: 'token_unavailable', reason };
    }

    const matches =
      options.hash !== null &&
      options.hash.length === live.tokenHash.length &&
      timingSafeEqual(options.hash, live.tokenHash);
    if (!matches) {
      await scope
        .update('bootstrap_tokens', {
          attempts: live.attempts + 1,
          last_attempt_at: now,
        })
        .where('id', '=', live.id)
        .execute();
      await audit('setup.token_failed', live.id, { reason: 'mismatch' });
      if (failureStartsPause(lockout.recentFailures)) {
        const pausedUntil = new Date(now.getTime() + PAUSE_WINDOW_MS);
        await audit('setup.token_paused', live.id, { paused_until: pausedUntil.toISOString() });
        return { ok: false, code: 'token_invalid', pausedUntil };
      }
      return { ok: false, code: 'token_invalid', pausedUntil: null };
    }

    await scope
      .update('bootstrap_tokens', { last_attempt_at: now })
      .where('id', '=', live.id)
      .execute();
    await audit('setup.token_accepted', live.id, {});
    if (state === 'uninitialized') {
      await transitionIn(scope, {
        from: 'uninitialized',
        to: 'bootstrapping',
        actor: { type: 'bootstrap_token', id: live.id },
        step: 'bootstrap_token',
        ip: options.ip ?? null,
        requestId: options.requestId ?? null,
        at: now,
      });
    }
    return { ok: true, tokenId: live.id, state: 'bootstrapping' };
  });
}

async function tokenEvents(scope: TenantScope, now: Date): Promise<TokenEvent[]> {
  const since = new Date(now.getTime() - PAUSE_WINDOW_MS);
  const rows = await scope
    .selectFrom('audit_events')
    .select(['action', 'at'])
    .where('action', 'in', TOKEN_EVENTS)
    .where('at', '>', since)
    .execute();
  return rows.map((row) => ({
    kind: row.action === 'setup.token_paused' ? 'paused' : 'failed',
    at: row.at.getTime(),
  }));
}

// ---------------------------------------------------------------------------------------------
// Status, for `GET /setup/api/state`: no token material.

export interface TokenStatus {
  /** `live` (usable), `expired`, or `none` (never issued, or disabled). */
  token: 'live' | 'expired' | 'none';
  expiresAt: Date | null;
  pausedUntil: Date | null;
}

export async function readTokenStatus(store: Store): Promise<TokenStatus> {
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const now = await databaseNow(store);
  const live = await liveToken(scope);
  const lockout = tokenLockout(await tokenEvents(scope, now), now.getTime());
  return {
    token: live === null ? 'none' : live.expiresAt <= now ? 'expired' : 'live',
    expiresAt: live?.expiresAt ?? null,
    pausedUntil: lockout.pausedUntil === null ? null : new Date(lockout.pausedUntil),
  };
}
