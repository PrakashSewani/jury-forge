// The first-owner claim and user sessions (first-run-setup Stage 3; security.md §5; technical-
// approach §3.9; WP 1-16b).
//
// - The claim is one transaction under the instance lock: the user (upserted by GitHub id), the
//   org's owner, slug, and name, every live bootstrap token disabled (`claimed`), the state
//   `bootstrapping -> claimed`, the audit row `owner_claimed`, and the owner's first session.
//   A second claim finds an owner and throws InstanceClaimedError.
// - A session is an opaque random token; only its SHA-256 is stored (`user_sessions.token_hash`).
//   It expires 8 h after its last use (idle) and 7 d after it was created (absolute), whichever is
//   first, and it can be revoked. MVP is a single operator (the claimed owner): this module stores
//   sessions for any user, and the caller decides who may sign in.

import { appendAudit } from './audit.ts';
import type { Claimant } from './intents.ts';
import { instanceOrgId } from './origin.ts';
import {
  databaseNow,
  InstanceClaimedError,
  lockInstance,
  type RequestContext,
  stateIn,
  transitionIn,
} from './setup.ts';
import type { Store } from './store.ts';

export const SESSION_IDLE_MS = 8 * 60 * 60_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;

export interface SessionUser {
  userId: string;
  githubId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface ClaimInput extends RequestContext {
  claimant: Claimant;
  userAgent?: string | null;
  /** SHA-256 of the new session token. */
  sessionHash: Buffer;
  /** The org's slug and name: the App's owner account (data-model.md, `orgs`). */
  orgLogin: string;
}

export async function claimInstance(
  store: Store,
  input: ClaimInput,
): Promise<{ userId: string; sessionId: string }> {
  requireHash(input.sessionHash);
  // A refusal is returned from the transaction, not thrown in it, so its audit row commits.
  const result = await store.transaction(async (tx) => {
    const { orgId, ownerUserId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const state = await stateIn(scope, true);
    if (ownerUserId !== null || state !== 'bootstrapping') {
      await appendAudit(scope, {
        actorType: 'github_user',
        actorId: String(input.claimant.githubId),
        action: 'setup.claim_refused',
        after: { reason: 'instance_claimed', login: input.claimant.login, state },
        ip: input.ip ?? null,
        requestId: input.requestId ?? null,
      });
      return null;
    }
    const now = await databaseNow(tx);
    const userId = await upsertUser(tx, input.claimant);
    await tx.instance
      .updateTable('orgs')
      .set({ owner_user_id: userId, slug: input.orgLogin.toLowerCase(), name: input.orgLogin })
      .where('id', '=', orgId)
      .execute();
    await scope
      .update('bootstrap_tokens', { disabled_at: now, disabled_reason: 'claimed' })
      .where('disabled_at', 'is', null)
      .execute();
    await transitionIn(scope, {
      from: 'bootstrapping',
      to: 'claimed',
      actor: { type: 'user', id: userId },
      step: 'owner_claim',
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    await appendAudit(scope, {
      actorType: 'user',
      actorId: userId,
      action: 'owner_claimed',
      targetType: 'org',
      targetId: orgId,
      after: {
        github_id: input.claimant.githubId,
        login: input.claimant.login,
        user_agent: (input.userAgent ?? '').slice(0, 256),
      },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    const sessionId = await insertSession(tx, userId, input.sessionHash, now);
    await appendAudit(scope, {
      actorType: 'user',
      actorId: userId,
      action: 'auth.signed_in',
      targetType: 'user_session',
      targetId: sessionId,
      after: { via: 'owner_claim' },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    return { userId, sessionId };
  });
  if (result === null) throw new InstanceClaimedError('The instance already has an owner.');
  return result;
}

/** The claimed owner, or null before the claim. */
export async function readOwner(store: Store): Promise<SessionUser | null> {
  const orgId = await instanceOrgId(store);
  const row = await store.instance
    .selectFrom('orgs')
    .innerJoin('users', 'users.id', 'orgs.owner_user_id')
    .select([
      'users.id',
      'users.github_id',
      'users.login',
      'users.display_name',
      'users.avatar_url',
    ])
    .where('orgs.id', '=', orgId)
    .executeTakeFirst();
  return row === undefined ? null : toUser(row);
}

/** A sign-in after the claim: refreshes the user's profile and opens a session. */
export async function signIn(
  store: Store,
  input: RequestContext & { claimant: Claimant; sessionHash: Buffer },
): Promise<{ userId: string; sessionId: string }> {
  requireHash(input.sessionHash);
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const now = await databaseNow(tx);
    const userId = await upsertUser(tx, input.claimant);
    const sessionId = await insertSession(tx, userId, input.sessionHash, now);
    await appendAudit(tx.forOrg(orgId), {
      actorType: 'user',
      actorId: userId,
      action: 'auth.signed_in',
      targetType: 'user_session',
      targetId: sessionId,
      after: { via: 'github_oauth' },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    return { userId, sessionId };
  });
}

export interface ActiveSession {
  sessionId: string;
  user: SessionUser;
  lastSeenAt: Date;
  /** When this session last completed a fresh GitHub sign-in for a sensitive action (WP 1-16d). */
  reauthenticatedAt: Date | null;
  /** The database's clock when the session was looked up, to judge freshness on one clock. */
  now: Date;
}

/**
 * The live session with this token hash, or null (unknown, revoked, idle, or past its absolute
 * limit). Extends the idle limit when the session was last seen more than a minute ago.
 */
export async function useSession(store: Store, hash: Buffer): Promise<ActiveSession | null> {
  if (hash.length !== 32) return null;
  const now = await databaseNow(store);
  const row = await store.instance
    .selectFrom('user_sessions')
    .innerJoin('users', 'users.id', 'user_sessions.user_id')
    .select([
      'user_sessions.id as session_id',
      'user_sessions.last_seen_at',
      'user_sessions.reauthenticated_at',
      'user_sessions.idle_expires_at',
      'user_sessions.absolute_expires_at',
      'user_sessions.revoked_at',
      'users.id',
      'users.github_id',
      'users.login',
      'users.display_name',
      'users.avatar_url',
    ])
    .where('user_sessions.token_hash', '=', hash)
    .executeTakeFirst();
  if (
    row === undefined ||
    row.revoked_at !== null ||
    row.idle_expires_at <= now ||
    row.absolute_expires_at <= now
  ) {
    return null;
  }
  if (now.getTime() - row.last_seen_at.getTime() > 60_000) {
    const idle = new Date(
      Math.min(now.getTime() + SESSION_IDLE_MS, row.absolute_expires_at.getTime()),
    );
    await store.instance
      .updateTable('user_sessions')
      .set({ last_seen_at: now, idle_expires_at: idle })
      .where('id', '=', row.session_id)
      .where('revoked_at', 'is', null)
      .execute();
  }
  return {
    sessionId: row.session_id,
    user: toUser(row),
    lastSeenAt: row.last_seen_at,
    reauthenticatedAt: row.reauthenticated_at,
    now,
  };
}

/**
 * Marks a live session as just re-authenticated (the callback of a `reauth` intent) and audits it.
 * Returns false when the session is gone (revoked, or not this user's): nothing is stamped.
 */
export async function stampReauth(
  store: Store,
  input: RequestContext & { sessionId: string; userId: string },
): Promise<boolean> {
  return store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const now = await databaseNow(tx);
    const result = await tx.instance
      .updateTable('user_sessions')
      .set({ reauthenticated_at: now })
      .where('id', '=', input.sessionId)
      .where('user_id', '=', input.userId)
      .where('revoked_at', 'is', null)
      .where('idle_expires_at', '>', now)
      .where('absolute_expires_at', '>', now)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) return false;
    await appendAudit(tx.forOrg(orgId), {
      actorType: 'user',
      actorId: input.userId,
      action: 'auth.reauthenticated',
      targetType: 'user_session',
      targetId: input.sessionId,
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
    return true;
  });
}

export async function revokeSession(
  store: Store,
  input: RequestContext & { sessionId: string; userId: string },
): Promise<void> {
  await store.transaction(async (tx) => {
    const orgId = await instanceOrgId(tx);
    const now = await databaseNow(tx);
    const result = await tx.instance
      .updateTable('user_sessions')
      .set({ revoked_at: now })
      .where('id', '=', input.sessionId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) return;
    await appendAudit(tx.forOrg(orgId), {
      actorType: 'user',
      actorId: input.userId,
      action: 'auth.signed_out',
      targetType: 'user_session',
      targetId: input.sessionId,
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      at: now,
    });
  });
}

async function upsertUser(tx: Store, claimant: Claimant): Promise<string> {
  const row = await tx.instance
    .insertInto('users')
    .values({
      github_id: claimant.githubId,
      login: claimant.login,
      display_name: claimant.name,
      avatar_url: claimant.avatarUrl,
    })
    .onConflict((conflict) =>
      conflict.column('github_id').doUpdateSet({
        login: claimant.login,
        display_name: claimant.name,
        avatar_url: claimant.avatarUrl,
      }),
    )
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function insertSession(tx: Store, userId: string, hash: Buffer, now: Date): Promise<string> {
  const row = await tx.instance
    .insertInto('user_sessions')
    .values({
      user_id: userId,
      token_hash: hash,
      created_at: now,
      last_seen_at: now,
      idle_expires_at: new Date(now.getTime() + SESSION_IDLE_MS),
      absolute_expires_at: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

function toUser(row: {
  id: string;
  github_id: string | number | bigint;
  login: string;
  display_name: string | null;
  avatar_url: string | null;
}): SessionUser {
  return {
    userId: row.id,
    githubId: Number(row.github_id),
    login: row.login,
    name: row.display_name,
    avatarUrl: row.avatar_url,
  };
}

function requireHash(hash: Buffer): void {
  if (hash.length !== 32) throw new Error('A session token hash is 32 bytes.');
}
