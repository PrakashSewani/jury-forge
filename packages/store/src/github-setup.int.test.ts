// WP 1-16c: the selected installation and the webhook check against PostgreSQL 17
// (first-run-setup Stage 2, acceptance criteria 5 and 6; ADR-0036).
import { createHash } from 'node:crypto';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimInstance } from './auth.ts';
import {
  InstallationBeforeClaimError,
  InstallationSelectedError,
  readActiveInstallation,
  readWebhookCheck,
  recordFrontProof,
  recordVerifiedDelivery,
  recordWebhookRequest,
  selectInstallation,
} from './github-setup.ts';
import { migrate } from './migrations.ts';
import { issueBootstrapToken, verifyBootstrapToken } from './setup.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp116c_github_${++databaseCount}`;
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
    store: createStore({ databaseUrl: url.toString(), maxConnections: 6 }),
    url: url.toString(),
  };
}

async function actions(url: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query<{ action: string }>(
      'select action from audit_events order by at, action',
    );
    return result.rows.map((row) => row.action);
  } finally {
    await client.end();
  }
}

const hashOf = (value: string) => createHash('sha256').update(value).digest();

async function claimed(store: Store): Promise<string> {
  await issueBootstrapToken(store, {
    hash: hashOf('token'),
    ttlMs: 86_400_000,
    actor: { type: 'system' },
    reason: 'boot',
  });
  expect((await verifyBootstrapToken(store, { hash: hashOf('token') })).ok).toBe(true);
  const owner = await claimInstance(store, {
    claimant: { githubId: 583231, login: 'octocat', name: null, avatarUrl: null },
    sessionHash: hashOf('session'),
    orgLogin: 'Acme',
  });
  return owner.userId;
}

const ACME = { externalId: 11, accountLogin: 'Acme', accountType: 'organization' as const };

describe.runIf(runtime)('installation selection and the webhook check (WP 1-16c)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('stores one installation after the claim: before it refused, the same again a no-op, another refused', async () => {
    const { store, url } = await freshStore();
    try {
      await expect(
        selectInstallation(store, { ...ACME, actor: { type: 'user' } }),
      ).rejects.toBeInstanceOf(InstallationBeforeClaimError);
      const userId = await claimed(store);
      const actor = { type: 'user', id: userId };
      const first = await selectInstallation(store, { ...ACME, actor, ip: '203.0.113.7' });
      expect(first.changed).toBe(true);
      expect(await readActiveInstallation(store)).toEqual({ id: first.installation.id, ...ACME });
      expect((await selectInstallation(store, { ...ACME, actor })).changed).toBe(false);
      const other = selectInstallation(store, {
        externalId: 12,
        accountLogin: 'octocat',
        accountType: 'user',
        actor,
      });
      await expect(other).rejects.toBeInstanceOf(InstallationSelectedError);
      expect((await actions(url)).filter((a) => a === 'installation.selected')).toHaveLength(1);
    } finally {
      await store.destroy();
    }
  });

  it('counts a signed delivery once per host, and once more after each redelivery request', async () => {
    const { store, url } = await freshStore();
    try {
      const delivery = (guid: string, host = 'jury.example.com') =>
        recordVerifiedDelivery(store, { guid, event: 'installation', host });
      expect(await readWebhookCheck(store)).toEqual({
        requestedAt: null,
        verified: null,
        frontProof: null,
      });
      expect(await delivery('d-1')).toBe(true);
      expect(await delivery('d-2')).toBe(false);
      const requestedAt = await recordWebhookRequest(store, {
        deliveryGuid: 'd-1',
        actor: { type: 'user' },
      });
      expect(await delivery('d-1')).toBe(true);
      expect(await delivery('d-3')).toBe(false);
      // A new origin's host needs its own delivery.
      expect(await delivery('d-4', 'review.example.org')).toBe(true);
      const check = await readWebhookCheck(store);
      expect(check.requestedAt).toEqual(requestedAt);
      expect(check.verified).toMatchObject({ guid: 'd-4', host: 'review.example.org' });
      expect((check.verified?.at as Date) >= requestedAt).toBe(true);

      // Concurrent first deliveries: exactly one counts.
      const { store: other } = await freshStore();
      try {
        const results = await Promise.all(
          ['a', 'b', 'c', 'd'].map((guid) =>
            recordVerifiedDelivery(other, { guid, event: 'ping', host: 'jury.example.com' }),
          ),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
      } finally {
        await other.destroy();
      }
      expect((await actions(url)).filter((a) => a === 'webhook.verified')).toHaveLength(3);
    } finally {
      await store.destroy();
    }
  });

  it('records the front proof and audits only a change of outcome or origin', async () => {
    const { store, url } = await freshStore();
    try {
      const origin = 'https://jury.example.com';
      const failed = await recordFrontProof(store, { ok: false, reason: 'insecure_ssl', origin });
      expect(failed).toMatchObject({ ok: false, reason: 'insecure_ssl', origin });
      await recordFrontProof(store, { ok: false, reason: 'insecure_ssl', origin });
      await recordFrontProof(store, { ok: true, reason: null, origin });
      await recordFrontProof(store, { ok: true, reason: null, origin: 'https://other.example' });
      expect((await readWebhookCheck(store)).frontProof).toMatchObject({
        ok: true,
        origin: 'https://other.example',
      });
      expect((await actions(url)).filter((a) => a === 'origin.front_proof')).toHaveLength(3);
    } finally {
      await store.destroy();
    }
  });
});
