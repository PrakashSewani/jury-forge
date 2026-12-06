// WP 1-23: webhook deliveries against a real PostgreSQL 17 (migration 0013; technical-approach §5.1).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { createStore, type Store } from './store.ts';
import {
  acceptDelivery,
  claimDelivery,
  finishDelivery,
  PAYLOAD_RETENTION_MS,
  readDelivery,
  setInstallationStatus,
  upsertRepositories,
} from './webhooks.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh(): Promise<{ store: Store; installationId: string }> {
  const name = `wp123_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 8 });
  const orgId = await instanceOrgId(store);
  const installation = await store
    .forOrg(orgId)
    .insertInto('installations', {
      forge: 'github',
      base_url: 'https://github.com',
      external_id: '11',
      account_login: 'acme',
      account_type: 'organization',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { store, installationId: installation.id };
}

const accept = (store: Store, over: Partial<Parameters<typeof acceptDelivery>[1]> = {}) =>
  acceptDelivery(store, {
    deliveryId: 'd-1',
    event: 'pull_request',
    action: 'labeled',
    installationExternalId: 11,
    payload: Buffer.from('{"action":"labeled"}'),
    ...over,
  });

describe.runIf(runtime)('webhook deliveries (WP 1-23)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  async function withStore<T>(
    fn: (c: { store: Store; installationId: string }) => Promise<T>,
  ): Promise<T> {
    const c = await fresh();
    try {
      return await fn(c);
    } finally {
      await c.store.destroy();
    }
  }

  it('records a delivery, keeps its payload for 30 days, links its installation, and runs the enqueue in the same transaction', async () => {
    await withStore(async ({ store, installationId }) => {
      const enqueued: { id: string; orgId: string }[] = [];
      const at = new Date('2026-12-06T10:00:00Z');
      const result = await accept(store, {
        at,
        enqueue: async (_tx, row) => void enqueued.push(row),
      });
      expect(result).toMatchObject({ duplicate: false, ignored: false });
      const row = await readDelivery(store, 'd-1');
      expect(row).toMatchObject({
        event: 'pull_request',
        action: 'labeled',
        status: 'received',
        processed_at: null,
        intent: null,
        installation_id: installationId,
      });
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]?.id).toBe(row?.id);
      const claimed = await claimDelivery(store, row?.id as string);
      expect(claimed?.payload?.toString()).toBe('{"action":"labeled"}');
      const artefact = await store
        .forOrg(await instanceOrgId(store))
        .selectFrom('artefacts')
        .select(['kind', 'expires_at', 'redacted'])
        .executeTakeFirstOrThrow();
      expect(artefact).toMatchObject({ kind: 'webhook_payload', redacted: false });
      expect(artefact.expires_at.getTime() - at.getTime()).toBe(PAYLOAD_RETENTION_MS);
    });
  });

  it('answers a repeat as a duplicate and enqueues nothing', async () => {
    await withStore(async ({ store }) => {
      let jobs = 0;
      const enqueue = async () => {
        jobs += 1;
      };
      await accept(store, { enqueue });
      expect(await accept(store, { enqueue })).toEqual({ duplicate: true });
      expect(jobs).toBe(1);
      const rows = await store
        .forOrg(await instanceOrgId(store))
        .selectFrom('webhook_deliveries')
        .select('id')
        .execute();
      expect(rows).toHaveLength(1);
      expect(
        await store
          .forOrg(await instanceOrgId(store))
          .selectFrom('artefacts')
          .select('id')
          .execute(),
      ).toHaveLength(1);
    });
  });

  it('lets exactly one of many simultaneous copies through', async () => {
    await withStore(async ({ store }) => {
      let jobs = 0;
      const results = await Promise.all(
        Array.from({ length: 12 }, () =>
          accept(store, {
            enqueue: async () => {
              jobs += 1;
            },
          }),
        ),
      );
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(jobs).toBe(1);
    });
  });

  it('stores nothing when the enqueue fails, so the delivery can be sent again', async () => {
    await withStore(async ({ store }) => {
      await expect(
        accept(store, {
          enqueue: async () => {
            throw new Error('queue down');
          },
        }),
      ).rejects.toThrow('queue down');
      expect(await readDelivery(store, 'd-1')).toBeNull();
      expect(
        await store
          .forOrg(await instanceOrgId(store))
          .selectFrom('artefacts')
          .select('id')
          .execute(),
      ).toEqual([]);
      expect(await accept(store, { enqueue: async () => {} })).toMatchObject({ duplicate: false });
    });
  });

  it('records an ignored delivery as finished, with no payload and no job', async () => {
    await withStore(async ({ store }) => {
      let jobs = 0;
      const result = await accept(store, {
        ignore: 'ignored:stale',
        payload: null,
        enqueue: async () => {
          jobs += 1;
        },
      });
      expect(result).toMatchObject({ duplicate: false, ignored: true });
      expect(jobs).toBe(0);
      const row = await readDelivery(store, 'd-1');
      expect(row).toMatchObject({ status: 'ignored', intent: 'ignored:stale' });
      expect(row?.processed_at).toBeInstanceOf(Date);
      expect(
        await store
          .forOrg(await instanceOrgId(store))
          .selectFrom('artefacts')
          .select('id')
          .execute(),
      ).toEqual([]);
    });
  });

  it('does not link an installation it does not know, and the delivery still lands', async () => {
    await withStore(async ({ store }) => {
      await accept(store, { installationExternalId: 999 });
      expect((await readDelivery(store, 'd-1'))?.installation_id).toBeNull();
    });
  });

  it('claims a delivery only while it waits, and finishes it once', async () => {
    await withStore(async ({ store }) => {
      await accept(store);
      const id = (await readDelivery(store, 'd-1'))?.id as string;
      expect(await claimDelivery(store, id)).not.toBeNull();
      expect(
        await finishDelivery(store, { id, status: 'processed', intent: 'review_requested' }),
      ).toBe(true);
      expect(await claimDelivery(store, id)).toBeNull();
      expect(await finishDelivery(store, { id, status: 'failed', intent: 'failed' })).toBe(false);
      expect(await readDelivery(store, 'd-1')).toMatchObject({
        status: 'processed',
        intent: 'review_requested',
      });
      expect(await claimDelivery(store, '00000000-0000-7000-8000-000000000000')).toBeNull();
    });
  });

  it('follows an installation’s status, with an audit row, and ignores one it does not have', async () => {
    await withStore(async ({ store }) => {
      expect(
        await setInstallationStatus(store, {
          externalId: 11,
          status: 'suspended',
          requestId: 'r1',
        }),
      ).toBe(true);
      expect(await setInstallationStatus(store, { externalId: 11, status: 'suspended' })).toBe(
        false,
      );
      expect(await setInstallationStatus(store, { externalId: 999, status: 'removed' })).toBe(
        false,
      );
      const orgId = await instanceOrgId(store);
      const status = await store
        .forOrg(orgId)
        .selectFrom('installations')
        .select('status')
        .executeTakeFirstOrThrow();
      expect(status.status).toBe('suspended');
      const audit = await store
        .forOrg(orgId)
        .selectFrom('audit_events')
        .selectAll()
        .where('action', '=', 'installation.suspended')
        .execute();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_type: 'github', request_id: 'r1' });
      expect(audit[0]?.before).toEqual({ status: 'active' });
    });
  });

  it('keeps repositories current: new, renamed, and made private', async () => {
    await withStore(async ({ store }) => {
      const facts = (over: Record<string, unknown> = {}) => ({
        externalId: 4242,
        fullName: 'acme/orders',
        private: false,
        defaultBranch: 'main',
        ...over,
      });
      expect(
        await upsertRepositories(store, {
          installationExternalId: 11,
          repositories: [facts(), facts({ externalId: 4243, fullName: 'acme/billing' })],
        }),
      ).toBe(2);
      expect(
        await upsertRepositories(store, {
          installationExternalId: 11,
          repositories: [
            facts({ fullName: 'acme/orders-api', private: true, defaultBranch: null }),
          ],
        }),
      ).toBe(1);
      const repos = await store
        .forOrg(await instanceOrgId(store))
        .selectFrom('repositories')
        .select(['external_id', 'full_name', 'private', 'default_branch'])
        .orderBy('external_id')
        .execute();
      expect(repos).toEqual([
        {
          external_id: '4242',
          full_name: 'acme/orders-api',
          private: true,
          default_branch: 'main',
        },
        { external_id: '4243', full_name: 'acme/billing', private: false, default_branch: 'main' },
      ]);
      expect(
        await upsertRepositories(store, { installationExternalId: 999, repositories: [facts()] }),
      ).toBe(0);
      expect(
        await upsertRepositories(store, { installationExternalId: 11, repositories: [] }),
      ).toBe(0);
    });
  });

  it('does not write repositories for a suspended installation', async () => {
    await withStore(async ({ store }) => {
      await setInstallationStatus(store, { externalId: 11, status: 'suspended' });
      expect(
        await upsertRepositories(store, {
          installationExternalId: 11,
          repositories: [{ externalId: 1, fullName: 'a/b', private: false, defaultBranch: 'main' }],
        }),
      ).toBe(0);
    });
  });
});
