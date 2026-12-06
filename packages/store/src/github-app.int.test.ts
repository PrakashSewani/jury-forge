// WP 1-16a: the GitHub App record and the setup intents against a real PostgreSQL 17
// (migration 0009; first-run-setup Stage 2).
import { createHash } from 'node:crypto';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGithubApp,
  GithubAppExistsError,
  type GithubAppFacts,
  GithubAppStateError,
  readAppSecret,
  readGithubApp,
} from './github-app.ts';
import { consumeSetupIntent, createSetupIntent } from './intents.ts';
import { migrate } from './migrations.ts';
import { issueBootstrapToken, transitionSetupState } from './setup.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp116a_app_${++databaseCount}`;
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  await migrate({ databaseUrl: url.toString() });
  return {
    store: createStore({ databaseUrl: url.toString(), maxConnections: 4 }),
    url: url.toString(),
  };
}

async function sql<T extends pg.QueryResultRow>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(text)).rows;
  } finally {
    await client.end();
  }
}

const hashOf = (value: string) => createHash('sha256').update(value).digest();
const sealed = (label: string) => ({
  ciphertext: Buffer.from(`c-${label}`),
  wrappedDek: Buffer.from(`d-${label}`),
  keyId: 'k1-test',
});
const FACTS: GithubAppFacts = {
  appId: 4242,
  slug: 'jury-forge-test',
  clientId: 'Iv1.abc',
  ownerLogin: 'acme',
  ownerType: 'organization',
  htmlUrl: 'https://github.com/apps/jury-forge-test',
  apiBaseUrl: 'https://api.github.com',
  createdVia: 'manifest',
};
const SEALED = {
  github_app_private_key: sealed('pem'),
  github_client_secret: sealed('client'),
  github_webhook_secret: sealed('hook'),
};

async function withToken(store: Store): Promise<string> {
  const issued = await issueBootstrapToken(store, {
    hash: hashOf('token'),
    ttlMs: 86_400_000,
    actor: { type: 'system' },
    reason: 'boot',
  });
  return issued.tokenId;
}

describe.runIf(runtime)('GitHub App record and setup intents (WP 1-16a)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('uses an intent once, within 10 minutes, while its token is live', async () => {
    const { store, url } = await freshStore();
    try {
      const tokenId = await withToken(store);
      const intent = await createSetupIntent(store, {
        purpose: 'github_manifest',
        stateHash: hashOf('state-1'),
        tokenId,
      });
      const use = (state: string, purpose: 'github_manifest' | 'owner_claim' = 'github_manifest') =>
        consumeSetupIntent(store, { purpose, stateHash: hashOf(state), ip: '127.0.0.1' });
      expect(await use('state-1', 'owner_claim')).toEqual({ ok: false, reason: 'unknown' });
      expect(await use('state-1')).toEqual({
        ok: true,
        intentId: intent.intentId,
        tokenId,
        pkceVerifier: null,
        claimant: null,
        sessionId: null,
      });
      expect(await use('state-1')).toEqual({ ok: false, reason: 'used' });
      expect(await use('nope')).toEqual({ ok: false, reason: 'unknown' });

      await createSetupIntent(store, {
        purpose: 'github_manifest',
        stateHash: hashOf('state-old'),
        tokenId,
      });
      await sql(
        url,
        `update setup_intents set created_at = now() - interval '20 minutes',
           expires_at = now() - interval '10 minutes' where state_hash = '\\x${hashOf('state-old').toString('hex')}'`,
      );
      expect(await use('state-old')).toEqual({ ok: false, reason: 'expired' });

      await createSetupIntent(store, {
        purpose: 'github_manifest',
        stateHash: hashOf('state-rotated'),
        tokenId,
      });
      await issueBootstrapToken(store, {
        hash: hashOf('token-2'),
        ttlMs: 86_400_000,
        actor: { type: 'host_cli' },
        reason: 'rotated',
      });
      expect(await use('state-rotated')).toEqual({ ok: false, reason: 'token_closed' });

      const actions = await sql<{ action: string; n: string }>(
        url,
        `select action, count(*) as n from audit_events where action like 'setup.intent_%'
         group by action order by action`,
      );
      expect(actions).toEqual([
        // An unknown state is not audited (intents.ts), so 3 of the 5 refusals are rows.
        { action: 'setup.intent_refused', n: '3' },
        { action: 'setup.intent_used', n: '1' },
      ]);
    } finally {
      await store.destroy();
    }
  });

  it('stores the App once, with three sealed secrets and an audit row', async () => {
    const { store, url } = await freshStore();
    try {
      expect(await readGithubApp(store)).toBeNull();
      const record = await createGithubApp(store, {
        facts: FACTS,
        sealed: SEALED,
        actor: { type: 'setup_intent', id: 'i-1' },
        ip: '127.0.0.1',
      });
      expect(await readGithubApp(store)).toEqual(record);
      expect(await readAppSecret(store, 'github_client_secret')).toEqual(
        SEALED.github_client_secret,
      );
      const kinds = await sql<{ kind: string }>(url, 'select kind from secrets order by kind');
      expect(kinds.map((row) => row.kind)).toEqual([
        'github_app_private_key',
        'github_client_secret',
        'github_webhook_secret',
      ]);
      const [audit] = await sql<{ after: unknown }>(
        url,
        `select after from audit_events where action = 'github_app.created'`,
      );
      expect(audit?.after).toEqual({
        app_id: 4242,
        slug: 'jury-forge-test',
        owner: 'acme',
        owner_type: 'organization',
        created_via: 'manifest',
      });
      // No secret material in the setting.
      const [setting] = await sql<{ text: string }>(
        url,
        `select value::text as text from instance_settings where key = 'github_app'`,
      );
      expect(setting?.text).not.toMatch(/c-pem|c-client|c-hook/);

      await expect(
        createGithubApp(store, { facts: FACTS, sealed: SEALED, actor: { type: 'x' } }),
      ).rejects.toBeInstanceOf(GithubAppExistsError);
    } finally {
      await store.destroy();
    }
  });

  it('refuses to store an App after the claim', async () => {
    const { store } = await freshStore();
    try {
      await transitionSetupState(store, {
        from: 'uninitialized',
        to: 'bootstrapping',
        actor: { type: 'system' },
        step: 'test',
      });
      await transitionSetupState(store, {
        from: 'bootstrapping',
        to: 'claimed',
        actor: { type: 'system' },
        step: 'test',
      });
      await expect(
        createGithubApp(store, { facts: FACTS, sealed: SEALED, actor: { type: 'x' } }),
      ).rejects.toBeInstanceOf(GithubAppStateError);
    } finally {
      await store.destroy();
    }
  });
});
