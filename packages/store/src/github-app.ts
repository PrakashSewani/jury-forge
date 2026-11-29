// The GitHub App record and the setup intents (first-run-setup Stage 2; WP 1-16a).
//
// - The App is one per instance (data-model.md, `installations`): its public facts are the
//   instance setting `github_app`, and its private key, client secret, and webhook secret are
//   `secrets` rows sealed by the caller under the master key with the context `<org_id>/<kind>`.
//   It is written once, before the claim, in one transaction with its audit row
//   (`github_app.created`). A second App is refused: replacing it is an owner action later.
// - A setup intent is a single-use, 10-minute `state` bound to the bootstrap token (migration
//   0009). Using one locks the instance, checks that the token is still live, and sets `used_at`.

import { acceptsBootstrapToken } from '@jury-forge/domain';
import { appendAudit } from './audit.ts';
import type { SealedRecord } from './key-probe.ts';
import { instanceOrgId } from './origin.ts';
import { type Actor, databaseNow, lockInstance, type RequestContext, stateIn } from './setup.ts';
import type { Store } from './store.ts';

export const GITHUB_APP_SETTING_KEY = 'github_app';

export type AppSecretKind =
  | 'github_app_private_key'
  | 'github_client_secret'
  | 'github_webhook_secret';

export interface GithubAppFacts {
  appId: number;
  slug: string;
  clientId: string;
  ownerLogin: string;
  ownerType: 'user' | 'organization';
  htmlUrl: string;
  /** The REST base, `https://api.github.com` for github.com (GHES later). */
  apiBaseUrl: string;
  createdVia: 'manifest' | 'manual';
}

export interface GithubAppRecord extends GithubAppFacts {
  /** The `secrets` row of each credential. */
  secretIds: Record<AppSecretKind, string>;
}

export class GithubAppError extends Error {
  override name = 'GithubAppError';
}

export class GithubAppExistsError extends GithubAppError {
  override name = 'GithubAppExistsError';
}

/** The App can be stored only while setup is before the claim. */
export class GithubAppStateError extends GithubAppError {
  override name = 'GithubAppStateError';
}

export async function readGithubApp(store: Store): Promise<GithubAppRecord | null> {
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('instance_settings')
    .select('value')
    .where('key', '=', GITHUB_APP_SETTING_KEY)
    .executeTakeFirst();
  return row === undefined ? null : decode(row.value);
}

export interface CreateGithubApp extends RequestContext {
  facts: GithubAppFacts;
  sealed: Record<AppSecretKind, SealedRecord>;
  actor: Actor;
}

export async function createGithubApp(
  store: Store,
  input: CreateGithubApp,
): Promise<GithubAppRecord> {
  return store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const state = await stateIn(scope, false);
    if (!acceptsBootstrapToken(state)) {
      throw new GithubAppStateError(`Setup is ${state}; the App is created before the claim.`);
    }
    const existing = await scope
      .selectFrom('instance_settings')
      .select('key')
      .where('key', '=', GITHUB_APP_SETTING_KEY)
      .executeTakeFirst();
    if (existing !== undefined) throw new GithubAppExistsError('A GitHub App is already stored.');

    const secretIds = {} as Record<AppSecretKind, string>;
    for (const kind of APP_SECRET_KINDS) {
      const sealed = input.sealed[kind];
      const row = await scope
        .insertInto('secrets', {
          kind,
          ciphertext: sealed.ciphertext,
          wrapped_dek: sealed.wrappedDek,
          key_id: sealed.keyId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      secretIds[kind] = row.id;
    }
    const record: GithubAppRecord = { ...input.facts, secretIds };
    await scope
      .insertInto('instance_settings', {
        key: GITHUB_APP_SETTING_KEY,
        value: JSON.stringify(encode(record)),
        updated_by: null,
      })
      .execute();
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: 'github_app.created',
      targetType: 'github_app',
      targetId: String(input.facts.appId),
      after: {
        app_id: input.facts.appId,
        slug: input.facts.slug,
        owner: input.facts.ownerLogin,
        owner_type: input.facts.ownerType,
        created_via: input.facts.createdVia,
      },
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
    });
    return record;
  });
}

/** One sealed credential of the App, for the caller to open under the master key. */
export async function readAppSecret(store: Store, kind: AppSecretKind): Promise<SealedRecord> {
  const app = await readGithubApp(store);
  if (app === null) throw new GithubAppError('No GitHub App is stored.');
  const orgId = await instanceOrgId(store);
  const row = await store
    .forOrg(orgId)
    .selectFrom('secrets')
    .select(['ciphertext', 'wrapped_dek', 'key_id', 'kind'])
    .where('id', '=', app.secretIds[kind])
    .executeTakeFirst();
  if (row === undefined || row.kind !== kind) {
    throw new GithubAppError(`The App's ${kind} row is missing.`);
  }
  return { ciphertext: row.ciphertext, wrappedDek: row.wrapped_dek, keyId: row.key_id };
}

const APP_SECRET_KINDS: readonly AppSecretKind[] = [
  'github_app_private_key',
  'github_client_secret',
  'github_webhook_secret',
];

function encode(record: GithubAppRecord): Record<string, unknown> {
  return {
    app_id: record.appId,
    slug: record.slug,
    client_id: record.clientId,
    owner_login: record.ownerLogin,
    owner_type: record.ownerType,
    html_url: record.htmlUrl,
    api_base_url: record.apiBaseUrl,
    created_via: record.createdVia,
    secret_ids: record.secretIds,
  };
}

function decode(value: unknown): GithubAppRecord {
  const v = value as Record<string, unknown> | null;
  const ids = v?.['secret_ids'] as Record<string, unknown> | undefined;
  const text = (x: unknown) => typeof x === 'string' && x !== '';
  if (
    v === null ||
    typeof v !== 'object' ||
    !Number.isSafeInteger(v['app_id']) ||
    !text(v['slug']) ||
    !text(v['client_id']) ||
    !text(v['owner_login']) ||
    (v['owner_type'] !== 'user' && v['owner_type'] !== 'organization') ||
    !text(v['html_url']) ||
    !text(v['api_base_url']) ||
    (v['created_via'] !== 'manifest' && v['created_via'] !== 'manual') ||
    ids === undefined ||
    !APP_SECRET_KINDS.every((kind) => text(ids[kind]))
  ) {
    throw new GithubAppError('The stored GitHub App setting is not valid.');
  }
  return {
    appId: v['app_id'] as number,
    slug: v['slug'] as string,
    clientId: v['client_id'] as string,
    ownerLogin: v['owner_login'] as string,
    ownerType: v['owner_type'] as 'user' | 'organization',
    htmlUrl: v['html_url'] as string,
    apiBaseUrl: v['api_base_url'] as string,
    createdVia: v['created_via'] as 'manifest' | 'manual',
    secretIds: ids as Record<AppSecretKind, string>,
  };
}

// ---------------------------------------------------------------------------------------------
// Setup intents

export type IntentPurpose = 'github_manifest' | 'owner_claim';
export const SETUP_INTENT_TTL_MS = 10 * 60_000;

export async function createSetupIntent(
  store: Store,
  input: { purpose: IntentPurpose; stateHash: Buffer; tokenId: string; ttlMs?: number },
): Promise<{ intentId: string; expiresAt: Date }> {
  if (input.stateHash.length !== 32) throw new GithubAppError('A state hash is 32 bytes.');
  const orgId = await instanceOrgId(store);
  const now = await databaseNow(store);
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? SETUP_INTENT_TTL_MS));
  const row = await store
    .forOrg(orgId)
    .insertInto('setup_intents', {
      purpose: input.purpose,
      state_hash: input.stateHash,
      bootstrap_token_id: input.tokenId,
      created_at: now,
      expires_at: expiresAt,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { intentId: row.id, expiresAt };
}

export type ConsumeResult =
  | { ok: true; intentId: string; tokenId: string }
  | { ok: false; reason: 'unknown' | 'used' | 'expired' | 'token_closed' };

/** Uses an intent once. A refusal is audited (`setup.intent_refused`) and returned. */
export async function consumeSetupIntent(
  store: Store,
  input: RequestContext & { purpose: IntentPurpose; stateHash: Buffer },
): Promise<ConsumeResult> {
  return store.transaction(async (tx) => {
    const { orgId } = await lockInstance(tx);
    const scope = tx.forOrg(orgId);
    const now = await databaseNow(tx);
    const refuse = async (
      reason: 'unknown' | 'used' | 'expired' | 'token_closed',
      id: string | null,
    ) => {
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
      .select(['id', 'bootstrap_token_id', 'expires_at', 'used_at'])
      .where('state_hash', '=', input.stateHash)
      .where('purpose', '=', input.purpose)
      .forUpdate()
      .executeTakeFirst();
    if (intent === undefined) return refuse('unknown', null);
    if (intent.used_at !== null) return refuse('used', intent.id);
    if (intent.expires_at <= now) return refuse('expired', intent.id);
    const token = await scope
      .selectFrom('bootstrap_tokens')
      .select(['disabled_at', 'expires_at'])
      .where('id', '=', intent.bootstrap_token_id)
      .executeTakeFirstOrThrow();
    const state = await stateIn(scope, false);
    if (token.disabled_at !== null || token.expires_at <= now || !acceptsBootstrapToken(state)) {
      return refuse('token_closed', intent.id);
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
    return { ok: true, intentId: intent.id, tokenId: intent.bootstrap_token_id };
  });
}
