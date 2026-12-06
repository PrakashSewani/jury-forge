// Moving the origin after the GitHub App exists (ADR-0039; first-run-setup Stage 1.5 step 6;
// WP 1-16d). The caller has already checked the owner, a fresh re-authentication, and the new
// origin, and has moved the App's webhook URL on GitHub. This module does the part the database
// owns, in one transaction under the instance lock:
//
// 1. the cap: at most ORIGIN_MOVE_LIMIT moves in an hour, counted from the owner's `origin.changed`
//    audit rows (actor `user`; setup's own corrections before the App exists are by the bootstrap
//    token and are not moves), so it survives a restart and cannot be raced past;
// 2. the origin write, a compare-and-set with its `origin.changed` and `origin.tls_mode_set` audit;
// 3. every session ends (`auth.sessions_revoked`): the `__Host-` cookies are bound to the old host.
//
// Whether the owner has pasted the new callback URL on GitHub is not stored: it is derived. A move
// is "awaiting the callback" until a sign-in after it (`auth.signed_in`), which only works once
// GitHub has the new callback URL (ADR-0039 §4).

import {
  ORIGIN_MOVE_LIMIT,
  ORIGIN_MOVE_WINDOW_MS,
  originMoveCap,
  type TlsMode,
} from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import { instanceOrgId, OriginSettingError, writeOriginIn } from './origin.ts';
import { databaseNow, lockInstance, type RequestContext } from './setup.ts';
import type { Store, TenantScope } from './store.ts';

/** At most ORIGIN_MOVE_LIMIT moves an hour; `retryAt` is when a place frees up. */
export class OriginMoveLimitError extends OriginSettingError {
  override name = 'OriginMoveLimitError';
  readonly retryAt: Date;
  constructor(retryAt: Date) {
    super(
      `At most ${ORIGIN_MOVE_LIMIT} origin moves an hour; try again after ${retryAt.toISOString()}.`,
    );
    this.retryAt = retryAt;
  }
}

export interface OriginMoveInput extends RequestContext {
  /** The new canonical origin. */
  url: string;
  tlsMode: TlsMode;
  /** The version of the origin setting the caller read before it moved the webhook. */
  expectedVersion: number;
  /** The owner's user id. */
  userId: string;
}

export interface OriginMoveResult {
  version: number;
  sessionsRevoked: number;
}

/** When the origin moved within the cap's window, and the database's clock. */
export async function readOriginMoveTimes(store: Store): Promise<{ times: number[]; now: number }> {
  const orgId = await instanceOrgId(store);
  const now = await databaseNow(store);
  return { times: await movesIn(store.forOrg(orgId), now), now: now.getTime() };
}

async function movesIn(scope: TenantScope, now: Date): Promise<number[]> {
  const rows = await scope
    .selectFrom('audit_events')
    .select('at')
    .where('action', '=', 'origin.changed')
    .where('actor_type', '=', 'user')
    .where('at', '>', new Date(now.getTime() - ORIGIN_MOVE_WINDOW_MS))
    .execute();
  return rows.map((row) => row.at.getTime());
}

/** Throws OriginMoveLimitError, OriginConflictError, or OriginSettingError; nothing is written then. */
export async function moveOrigin(store: Store, input: OriginMoveInput): Promise<OriginMoveResult> {
  return store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const now = await databaseNow(tx);
    const cap = originMoveCap(await movesIn(scope, now), now.getTime());
    if (!cap.allowed) throw new OriginMoveLimitError(new Date(cap.retryAt));

    const version = await writeOriginIn(tx, {
      url: input.url,
      tlsMode: input.tlsMode,
      expectedVersion: input.expectedVersion,
      actor: { type: 'user', id: input.userId },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });

    const revoked = await tx.instance
      .updateTable('user_sessions')
      .set({ revoked_at: now })
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();
    await appendAudit(scope, {
      actorType: 'user',
      actorId: input.userId,
      action: 'auth.sessions_revoked',
      targetType: 'org',
      targetId: orgId,
      after: { count: revoked.length, reason: 'origin_changed' },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    return { version, sessionsRevoked: revoked.length };
  });
}

export type HookUrlAudit = 'github_app.hook_url_changed' | 'github_app.hook_url_restored';

/**
 * Audits what happened to the App's webhook URL on GitHub (ADR-0039 §2): the URLs only, never the
 * secret. `restored` is the best-effort undo after a move that failed once the URL had changed.
 */
export async function auditHookUrl(
  store: Store,
  input: RequestContext & { action: HookUrlAudit; from: string; to: string; userId: string },
): Promise<void> {
  const orgId = await instanceOrgId(store);
  await appendAudit(store.forOrg(orgId), {
    actorType: 'user',
    actorId: input.userId,
    action: input.action,
    targetType: 'github_app',
    before: { url: input.from },
    after: { url: input.to },
    ip: input.ip ?? null,
    requestId: input.requestId ?? null,
  });
}

export interface PendingOriginMove {
  /** The origin the instance moved to. */
  origin: string;
  movedAt: Date;
}

/**
 * The latest move that no sign-in has followed, or null. A sign-in after the move proves GitHub has
 * the new callback URL (ADR-0039 §4).
 */
export async function readPendingOriginMove(store: Store): Promise<PendingOriginMove | null> {
  const orgId = await instanceOrgId(store);
  const scope = store.forOrg(orgId);
  const moved = await scope
    .selectFrom('audit_events')
    .select(['at', 'after'])
    .where('action', '=', 'origin.changed')
    .where('actor_type', '=', 'user')
    .orderBy('at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (moved === undefined) return null;
  const signedIn = await scope
    .selectFrom('audit_events')
    .select('id')
    .where('action', '=', 'auth.signed_in')
    .where('at', '>', moved.at)
    .limit(1)
    .executeTakeFirst();
  if (signedIn !== undefined) return null;
  const url = (moved.after as { url?: unknown } | null)?.url;
  return typeof url === 'string' ? { origin: url, movedAt: moved.at } : null;
}
