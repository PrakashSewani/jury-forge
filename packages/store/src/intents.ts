// Single-use `state` values that travel through GitHub and back (migrations 0009, 0010, and 0011; WP 1-16a
// to 1-16d). Only the SHA-256 of a state is stored. Each lives 10 minutes and is used once.
//
// | purpose               | bound to             | usable while                     |
// | --------------------- | -------------------- | -------------------------------- |
// | `github_manifest`     | the bootstrap token  | before the claim, token live     |
// | `owner_claim`         | the bootstrap token  | before the claim, token live     |
// | `owner_claim_confirm` | the bootstrap token  | before the claim, token live     |
// | `login`               | nothing              | after the claim                  |
// | `reauth`              | the session that asked | after the claim (WP 1-16d)     |
//
// Using one locks the instance org row, so it is serialised with the claim and with token
// rotation. A refusal of a known state is audited (`setup.intent_refused`); an unknown state is
// only counted by the caller, so a flood of junk callbacks cannot flood the audit log.

import { acceptsBootstrapToken } from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import { databaseNow, lockInstance, type RequestContext, stateIn } from './setup.ts';
import type { Store } from './store.ts';

export type IntentPurpose =
  | 'github_manifest'
  | 'owner_claim'
  | 'owner_claim_confirm'
  | 'login'
  | 'reauth';
export const SETUP_INTENT_TTL_MS = 10 * 60_000;

/** The GitHub identity waiting for the operator's confirmation (Stage 3 step 2). */
export interface Claimant {
  githubId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export class IntentError extends Error {
  override name = 'IntentError';
}

export interface NewIntent {
  purpose: IntentPurpose;
  stateHash: Buffer;
  /** The bootstrap token's row; null exactly for `login` and `reauth`. */
  tokenId: string | null;
  /** The session that asked to re-authenticate; set exactly for `reauth`. */
  sessionId?: string | null;
  ttlMs?: number;
  pkceVerifier?: string | null;
  claimant?: Claimant | null;
}

export async function createSetupIntent(
  store: Store,
  input: NewIntent,
): Promise<{ intentId: string; expiresAt: Date }> {
  if (input.stateHash.length !== 32) throw new IntentError('A state hash is 32 bytes.');
  if ((input.purpose === 'login' || input.purpose === 'reauth') !== (input.tokenId === null)) {
    throw new IntentError('Only a login or re-authentication intent has no bootstrap token.');
  }
  if ((input.purpose === 'reauth') !== ((input.sessionId ?? null) !== null)) {
    throw new IntentError('A re-authentication intent carries the session that asked.');
  }
  if (input.purpose === 'owner_claim_confirm' && (input.claimant ?? null) === null) {
    throw new IntentError('A claim confirmation carries the claimant.');
  }
  const orgId = await instanceOrgId(store);
  const now = await databaseNow(store);
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? SETUP_INTENT_TTL_MS));
  const claimant = input.claimant ?? null;
  const row = await store
    .forOrg(orgId)
    .insertInto('setup_intents', {
      purpose: input.purpose,
      state_hash: input.stateHash,
      bootstrap_token_id: input.tokenId,
      created_at: now,
      expires_at: expiresAt,
      pkce_verifier: input.pkceVerifier ?? null,
      session_id: input.sessionId ?? null,
      claimant_github_id: claimant?.githubId ?? null,
      claimant_login: claimant?.login ?? null,
      claimant_name: claimant?.name ?? null,
      claimant_avatar_url: claimant?.avatarUrl ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { intentId: row.id, expiresAt };
}

export type IntentRefusal = 'unknown' | 'used' | 'expired' | 'token_closed' | 'not_claimed';

export type ConsumeResult =
  | {
      ok: true;
      intentId: string;
      tokenId: string | null;
      pkceVerifier: string | null;
      claimant: Claimant | null;
      /** The session a `reauth` intent was made for. */
      sessionId: string | null;
    }
  | { ok: false; reason: IntentRefusal };

/** Uses an intent once. A refusal of a known intent is audited and returned. */
export async function consumeSetupIntent(
  store: Store,
  input: RequestContext & { purpose: IntentPurpose; stateHash: Buffer },
): Promise<ConsumeResult> {
  return store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const now = await databaseNow(tx);
    const refuse = async (reason: IntentRefusal, id: string) => {
      await appendAudit(scope, {
        actorType: 'setup_intent',
        action: 'setup.intent_refused',
        targetType: 'setup_intent',
        targetId: id,
        after: { purpose: input.purpose, reason },
        ip: input.ip ?? null,
        requestId: input.requestId ?? null,
      });
      return { ok: false as const, reason };
    };
    const intent = await scope
      .selectFrom('setup_intents')
      .selectAll()
      .where('state_hash', '=', input.stateHash)
      .where('purpose', '=', input.purpose)
      .forUpdate()
      .executeTakeFirst();
    if (intent === undefined) return { ok: false, reason: 'unknown' };
    if (intent.used_at !== null) return refuse('used', intent.id);
    if (intent.expires_at <= now) return refuse('expired', intent.id);
    const state = await stateIn(scope, false);
    if (intent.bootstrap_token_id === null) {
      if (acceptsBootstrapToken(state)) return refuse('not_claimed', intent.id);
    } else {
      const token = await scope
        .selectFrom('bootstrap_tokens')
        .select(['disabled_at', 'expires_at'])
        .where('id', '=', intent.bootstrap_token_id)
        .executeTakeFirstOrThrow();
      if (token.disabled_at !== null || token.expires_at <= now || !acceptsBootstrapToken(state)) {
        return refuse('token_closed', intent.id);
      }
    }
    await scope.update('setup_intents', { used_at: now }).where('id', '=', intent.id).execute();
    await appendAudit(scope, {
      actorType: 'setup_intent',
      action: 'setup.intent_used',
      targetType: 'setup_intent',
      targetId: intent.id,
      after: { purpose: input.purpose },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
    });
    const claimant =
      intent.claimant_github_id === null || intent.claimant_login === null
        ? null
        : {
            githubId: Number(intent.claimant_github_id),
            login: intent.claimant_login,
            name: intent.claimant_name,
            avatarUrl: intent.claimant_avatar_url,
          };
    return {
      ok: true,
      intentId: intent.id,
      tokenId: intent.bootstrap_token_id,
      pkceVerifier: intent.pkce_verifier,
      claimant,
      sessionId: intent.session_id,
    };
  });
}
