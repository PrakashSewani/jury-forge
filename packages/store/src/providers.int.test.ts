// WP 1-19: providers and their model catalogs against a real PostgreSQL 17 (migration 0012;
// provider-model-discovery §1 to §3 and §6).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import {
  type CatalogEntry,
  createProvider,
  EmptyCatalogError,
  listProviderModels,
  listProviders,
  ProviderNameTakenError,
  ProviderNotFoundError,
  ProviderStoreError,
  providerKeyContext,
  readProvider,
  readProviderKey,
  recordRefreshFailure,
  refreshCatalog,
} from './providers.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();

let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp119_${++databaseCount}`;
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

const entry = (modelId: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  modelId,
  displayName: null,
  contextWindow: null,
  maxOutput: null,
  supportedEndpoints: ['chat'],
  prices: null,
  capabilities: {},
  lifecycle: 'active',
  pricingSource: null,
  enrichedFrom: null,
  ...over,
});
const priced = (input: string, output: string): Pick<CatalogEntry, 'prices' | 'pricingSource'> => ({
  prices: { input, output, cacheRead: null, cacheWrite: null },
  pricingSource: 'provider',
});
const actor = { type: 'user', id: null };
const SEALED = { ciphertext: Buffer.from('ct'), wrappedDek: Buffer.from('dek'), keyId: 'k1' };
const ORIGIN = 'https://api.example.test';

const baseInput = (name: string, models: CatalogEntry[]) => ({
  wire: 'openai_compatible' as const,
  name,
  baseUrl: `${ORIGIN}/v1`,
  allowedOrigin: ORIGIN,
  pinnedAddresses: null,
  sealKey: () => SEALED,
  models,
  actor,
});

describe.runIf(runtime)('providers and catalogs (WP 1-19)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  async function withStore<T>(fn: (store: Store, url: string) => Promise<T>): Promise<T> {
    const { store, url } = await freshStore();
    try {
      return await fn(store, url);
    } finally {
      await store.destroy();
    }
  }

  async function audit(store: Store, action: string) {
    const orgId = await instanceOrgId(store);
    return store
      .forOrg(orgId)
      .selectFrom('audit_events')
      .selectAll()
      .where('action', '=', action)
      .orderBy('at')
      .execute();
  }

  describe('createProvider', () => {
    it('stores the provider, a sealed key bound to its origin, the catalog, and one audit row', async () => {
      await withStore(async (store) => {
        const contexts: string[] = [];
        const provider = await createProvider(store, {
          ...baseInput('main', [
            entry('a', {
              displayName: 'Model A',
              contextWindow: 200000,
              maxOutput: 8000,
              supportedEndpoints: ['chat', 'messages'],
              capabilities: { chat: true, tools: true },
              ...priced('0.06', '0.36'),
              enrichedFrom: { registryVersion: 3 },
            }),
            entry('b'),
          ]),
          sealKey: (context) => {
            contexts.push(context);
            return SEALED;
          },
          audit: { key_check: 'completion' },
          ip: '203.0.113.9',
        });
        expect(provider).toMatchObject({
          kind: 'openai_compatible',
          name: 'main',
          baseUrl: `${ORIGIN}/v1`,
          allowedOrigin: ORIGIN,
          pinnedAddresses: null,
          hasKey: true,
          status: 'active',
          lastRefreshError: null,
          deletedAt: null,
        });
        expect(provider.catalogFetchedAt).toBeInstanceOf(Date);
        expect(provider.lastVerifiedAt).toBeInstanceOf(Date);

        // The seal context names the org, the provider, and the origin.
        const orgId = await instanceOrgId(store);
        expect(contexts).toEqual([providerKeyContext(orgId, provider.id, ORIGIN)]);
        const key = await readProviderKey(store, provider.id);
        expect(key?.context).toBe(contexts[0]);
        expect(key?.sealed.ciphertext.toString()).toBe('ct');

        const models = await listProviderModels(store, provider.id);
        expect(models.map((m) => m.modelId)).toEqual(['a', 'b']);
        expect(models[0]).toMatchObject({
          displayName: 'Model A',
          contextWindow: 200000,
          maxOutput: 8000,
          inputPrice: '0.060000000',
          outputPrice: '0.360000000',
          pricingSource: 'provider',
          capabilities: { chat: true, tools: true },
          supportedEndpoints: ['chat', 'messages'],
          registryVersion: 3,
          status: 'available',
          lifecycle: 'active',
          removedAt: null,
        });
        expect(models[0]?.priceUpdatedAt).toBeInstanceOf(Date);
        expect(models[1]).toMatchObject({
          inputPrice: null,
          pricingSource: null,
          priceUpdatedAt: null,
        });

        const rows = await audit(store, 'provider.added');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          actor_type: 'user',
          target_id: provider.id,
          ip: '203.0.113.9',
        });
        expect(rows[0]?.after).toMatchObject({
          name: 'main',
          has_key: true,
          models: 2,
          key_check: 'completion',
        });
      });
    });

    it('stores a provider with no key: hasKey is false and there is nothing to read', async () => {
      await withStore(async (store) => {
        const provider = await createProvider(store, {
          ...baseInput('open', [entry('a')]),
          sealKey: null,
        });
        expect(provider.hasKey).toBe(false);
        expect(await readProviderKey(store, provider.id)).toBeNull();
      });
    });

    it('pins a local provider to the addresses it resolved to, and reads them back as addresses', async () => {
      await withStore(async (store) => {
        const provider = await createProvider(store, {
          ...baseInput('ollama', [entry('llama3.1:8b')]),
          wire: 'local',
          baseUrl: 'http://ollama.lan:11434',
          allowedOrigin: 'http://ollama.lan:11434',
          pinnedAddresses: ['10.0.0.7', '::1'],
          sealKey: null,
        });
        expect(provider.kind).toBe('local');
        expect(provider.pinnedAddresses?.slice().sort()).toEqual(['10.0.0.7', '::1']);
        expect((await readProvider(store, provider.id))?.pinnedAddresses?.slice().sort()).toEqual([
          '10.0.0.7',
          '::1',
        ]);
      });
    });

    it('refuses pinned addresses on a hosted kind, and a local one without them', async () => {
      await withStore(async (store) => {
        await expect(
          createProvider(store, { ...baseInput('x', [entry('a')]), pinnedAddresses: ['10.0.0.7'] }),
        ).rejects.toThrow(ProviderStoreError);
        await expect(
          createProvider(store, { ...baseInput('y', [entry('a')]), wire: 'local' }),
        ).rejects.toThrow(ProviderStoreError);
        expect(await listProviders(store)).toEqual([]);
      });
    });

    it('stores nothing when it fails part way', async () => {
      await withStore(async (store) => {
        await expect(
          createProvider(store, {
            ...baseInput('doomed', [entry('a')]),
            sealKey: () => {
              throw new Error('seal failed');
            },
          }),
        ).rejects.toThrow('seal failed');
        await expect(createProvider(store, baseInput('empty', []))).rejects.toThrow(
          EmptyCatalogError,
        );
        const orgId = await instanceOrgId(store);
        const scope = store.forOrg(orgId);
        expect(await listProviders(store)).toEqual([]);
        expect(await scope.selectFrom('provider_models').select('id').execute()).toEqual([]);
        expect(await audit(store, 'provider.added')).toEqual([]);
        const secrets = await scope
          .selectFrom('secrets')
          .select('kind')
          .where('kind', '=', 'provider_api_key')
          .execute();
        expect(secrets).toEqual([]);
      });
    });

    it('keeps live names unique, frees a deleted name, and lets one of two racers win', async () => {
      await withStore(async (store, url) => {
        const first = await createProvider(store, baseInput('main', [entry('a')]));
        await expect(createProvider(store, baseInput('main', [entry('a')]))).rejects.toThrow(
          ProviderNameTakenError,
        );
        // Soft delete: the row stays, the name is free (migration 0012).
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        await client.query(
          "update providers set deleted_at = now(), status = 'disabled', secret_id = null where id = $1",
          [first.id],
        );
        await client.end();
        expect(await readProvider(store, first.id)).toBeNull();
        expect(await listProviders(store)).toEqual([]);
        const again = await createProvider(store, baseInput('main', [entry('a')]));
        expect(again.id).not.toBe(first.id);

        const results = await Promise.allSettled([
          createProvider(store, baseInput('race', [entry('a')])),
          createProvider(store, baseInput('race', [entry('a')])),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const loser = results.find((r) => r.status === 'rejected');
        expect((loser as PromiseRejectedResult).reason).toBeInstanceOf(ProviderNameTakenError);
      });
    });

    it('stores a catalog of thousands of models in chunks', async () => {
      await withStore(async (store) => {
        const many = Array.from({ length: 1500 }, (_, i) => entry(`model-${i}`, priced('1', '2')));
        const provider = await createProvider(store, baseInput('big', many));
        expect(await listProviderModels(store, provider.id)).toHaveLength(1500);
        const result = await refreshCatalog(store, {
          providerId: provider.id,
          models: many.slice(0, 1400),
          actor,
          trigger: 'cron',
        });
        expect(result).toMatchObject({ unchanged: 1400 });
        expect(result.removed).toHaveLength(100);
      });
    });
  });

  describe('refreshCatalog', () => {
    async function provider(store: Store, models: CatalogEntry[]) {
      return createProvider(store, baseInput('main', models));
    }

    it('adds, changes, removes, and returns models, and keeps what left the list', async () => {
      await withStore(async (store) => {
        const p = await provider(store, [
          entry('keep', priced('1', '2')),
          entry('change', { contextWindow: 1000 }),
          entry('leave'),
        ]);
        const before = await listProviderModels(store, p.id);
        const first = before.find((m) => m.modelId === 'keep');

        const second = await refreshCatalog(store, {
          providerId: p.id,
          models: [
            entry('keep', priced('1', '2')),
            entry('change', { contextWindow: 2000 }),
            entry('new'),
          ],
          actor,
          trigger: 'manual',
          at: new Date(Date.now() + 60_000),
        });
        expect(second).toMatchObject({
          added: ['new'],
          changed: ['change'],
          removed: ['leave'],
          returned: [],
          unchanged: 1,
          affectedReviewers: [],
          recovered: false,
        });
        const models = await listProviderModels(store, p.id);
        expect(models.map((m) => [m.modelId, m.status])).toEqual([
          ['change', 'available'],
          ['keep', 'available'],
          ['leave', 'removed'],
          ['new', 'available'],
        ]);
        const kept = models.find((m) => m.modelId === 'keep');
        expect(kept?.lastSeenAt.getTime()).toBeGreaterThan(first?.lastSeenAt.getTime() ?? 0);
        // Unchanged prices keep their date; a changed context window does not touch it.
        expect(kept?.priceUpdatedAt).toEqual(first?.priceUpdatedAt);
        expect(models.find((m) => m.modelId === 'change')?.contextWindow).toBe(2000);
        const left = models.find((m) => m.modelId === 'leave');
        expect(left?.removedAt).toBeInstanceOf(Date);
        expect(left?.firstSeenAt).toEqual(before.find((m) => m.modelId === 'leave')?.firstSeenAt);

        // It comes back: available again, reported as returned, not as added.
        const third = await refreshCatalog(store, {
          providerId: p.id,
          models: [
            entry('keep', priced('1', '2')),
            entry('change', { contextWindow: 2000 }),
            entry('new'),
            entry('leave'),
          ],
          actor,
          trigger: 'cron',
        });
        expect(third).toMatchObject({ added: [], returned: ['leave'], removed: [], unchanged: 3 });
        const back = (await listProviderModels(store, p.id)).find((m) => m.modelId === 'leave');
        expect(back).toMatchObject({ status: 'available', removedAt: null });
      });
    });

    it('treats the same price in another spelling as unchanged, and a new price as changed with a new date', async () => {
      await withStore(async (store) => {
        const p = await provider(store, [entry('m', priced('0.06', '0.36'))]);
        const a = (await listProviderModels(store, p.id))[0];
        const same = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('m', priced('0.060', '0.36'))],
          actor,
          trigger: 'cron',
        });
        expect(same).toMatchObject({ changed: [], unchanged: 1 });
        const later = new Date(Date.now() + 3_600_000);
        const changed = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('m', priced('0.07', '0.36'))],
          actor,
          trigger: 'cron',
          at: later,
        });
        expect(changed.changed).toEqual(['m']);
        const b = (await listProviderModels(store, p.id))[0];
        expect(b?.inputPrice).toBe('0.070000000');
        expect(b?.priceUpdatedAt?.getTime()).toBe(later.getTime());
        expect(a?.priceUpdatedAt?.getTime()).toBeLessThan(later.getTime());
      });
    });

    it('never overwrites a price the owner set', async () => {
      await withStore(async (store, url) => {
        const p = await provider(store, [entry('m', priced('1', '2'))]);
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        await client.query(
          "update provider_models set input_price = 9, output_price = 99, pricing_source = 'admin' where provider_id = $1",
          [p.id],
        );
        await client.end();
        const result = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('m', { ...priced('1', '2'), contextWindow: 5 })],
          actor,
          trigger: 'cron',
        });
        expect(result.changed).toEqual(['m']);
        const row = (await listProviderModels(store, p.id))[0];
        expect(row).toMatchObject({
          inputPrice: '9.000000000',
          outputPrice: '99.000000000',
          pricingSource: 'admin',
          contextWindow: 5,
        });
        // A refresh that changes nothing else leaves it unchanged too.
        const again = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('m', { ...priced('1', '2'), contextWindow: 5 })],
          actor,
          trigger: 'cron',
        });
        expect(again).toMatchObject({ changed: [], unchanged: 1 });
      });
    });

    it('refuses an empty list and leaves the catalog as it was', async () => {
      await withStore(async (store) => {
        const p = await provider(store, [entry('a'), entry('b')]);
        await expect(
          refreshCatalog(store, { providerId: p.id, models: [], actor, trigger: 'cron' }),
        ).rejects.toThrow(EmptyCatalogError);
        expect((await listProviderModels(store, p.id)).map((m) => m.status)).toEqual([
          'available',
          'available',
        ]);
      });
    });

    it('does not find a provider that does not exist, or in another state of deletion', async () => {
      await withStore(async (store) => {
        await expect(
          refreshCatalog(store, {
            providerId: '00000000-0000-7000-8000-000000000000',
            models: [entry('a')],
            actor,
            trigger: 'manual',
          }),
        ).rejects.toThrow(ProviderNotFoundError);
      });
    });

    it('flags the reviewers whose current version names a removed model, and only those', async () => {
      await withStore(async (store) => {
        const p = await provider(store, [entry('used'), entry('other'), entry('old-version-only')]);
        const models = await listProviderModels(store, p.id);
        const id = (modelId: string) => models.find((m) => m.modelId === modelId)?.id as string;
        const orgId = await instanceOrgId(store);
        const scope = store.forOrg(orgId);
        const reviewer = async (slug: string) =>
          (
            await scope
              .insertInto('reviewers', { slug, name: slug, role: 'correctness', built_in: false })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id;
        const version = (
          reviewerId: string,
          n: number,
          modelId: string | null,
          activated: boolean,
        ) =>
          scope
            .insertInto('reviewer_versions', {
              reviewer_id: reviewerId,
              version: n,
              prompt_hash: 'h',
              model_role: 'reasoning',
              provider_model_id: modelId,
              content_hash: `c${n}`,
              activated_at: activated ? new Date() : null,
            })
            .execute();
        const uses = await reviewer('uses-removed');
        await version(uses, 1, id('used'), true);
        const safe = await reviewer('uses-other');
        await version(safe, 1, id('other'), true);
        // Its removed model is in an older version: the current one names another model.
        const moved = await reviewer('moved-on');
        await version(moved, 1, id('old-version-only'), true);
        await version(moved, 2, id('other'), true);
        // A draft (not activated) version of a removed model does not count.
        const draft = await reviewer('draft-only');
        await version(draft, 1, id('other'), true);
        await version(draft, 2, id('used'), false);

        const result = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('other')],
          actor,
          trigger: 'cron',
        });
        expect(result.removed.sort()).toEqual(['old-version-only', 'used']);
        expect(result.affectedReviewers.map((r) => r.slug)).toEqual(['uses-removed']);
        const statuses = await scope
          .selectFrom('reviewers')
          .select(['slug', 'status'])
          .orderBy('slug')
          .execute();
        expect(statuses).toEqual([
          { slug: 'draft-only', status: 'active' },
          { slug: 'moved-on', status: 'active' },
          { slug: 'uses-other', status: 'active' },
          { slug: 'uses-removed', status: 'configuration_error' },
        ]);
        const audited = (await audit(store, 'provider.catalog_refreshed'))[0];
        expect(audited?.after).toMatchObject({ affected_reviewers: ['uses-removed'] });
      });
    });

    it('audits a manual refresh always and a scheduled one only when something changed', async () => {
      await withStore(async (store) => {
        const p = await provider(store, [entry('a')]);
        const same = { providerId: p.id, models: [entry('a')], actor };
        await refreshCatalog(store, { ...same, trigger: 'cron' });
        expect(await audit(store, 'provider.catalog_refreshed')).toHaveLength(0);
        await refreshCatalog(store, { ...same, trigger: 'manual', requestId: 'req-1' });
        const rows = await audit(store, 'provider.catalog_refreshed');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ request_id: 'req-1', target_id: p.id });
        await refreshCatalog(store, { ...same, models: [entry('a'), entry('b')], trigger: 'cron' });
        expect(await audit(store, 'provider.catalog_refreshed')).toHaveLength(2);
      });
    });
  });

  describe('recordRefreshFailure', () => {
    it('degrades a provider, keeps its catalog, and a later success recovers it', async () => {
      await withStore(async (store) => {
        const p = await createProvider(store, baseInput('main', [entry('a'), entry('b')]));
        await recordRefreshFailure(store, {
          providerId: p.id,
          code: 'provider_unreachable',
          actor,
          trigger: 'cron',
        });
        const degraded = await readProvider(store, p.id);
        expect(degraded).toMatchObject({
          status: 'degraded',
          lastRefreshError: 'provider_unreachable',
        });
        expect(degraded?.catalogFetchedAt).toEqual(p.catalogFetchedAt);
        expect((await listProviderModels(store, p.id)).map((m) => m.status)).toEqual([
          'available',
          'available',
        ]);
        const failed = await audit(store, 'provider.refresh_failed');
        expect(failed[0]?.after).toEqual({
          trigger: 'cron',
          code: 'provider_unreachable',
          status_was: 'active',
        });

        const ok = await refreshCatalog(store, {
          providerId: p.id,
          models: [entry('a'), entry('b')],
          actor,
          trigger: 'cron',
        });
        expect(ok.recovered).toBe(true);
        expect(await readProvider(store, p.id)).toMatchObject({
          status: 'active',
          lastRefreshError: null,
        });
        // The recovery is a change worth a row even though the catalog did not move.
        expect(await audit(store, 'provider.catalog_refreshed')).toHaveLength(1);
      });
    });

    it('records the code but keeps a disabled provider disabled, and ignores one that is gone', async () => {
      await withStore(async (store, url) => {
        const p = await createProvider(store, baseInput('main', [entry('a')]));
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        await client.query("update providers set status = 'disabled' where id = $1", [p.id]);
        await client.end();
        await recordRefreshFailure(store, {
          providerId: p.id,
          code: 'provider_auth_failed',
          actor,
          trigger: 'manual',
        });
        expect(await readProvider(store, p.id)).toMatchObject({
          status: 'disabled',
          lastRefreshError: 'provider_auth_failed',
        });
        await recordRefreshFailure(store, {
          providerId: '00000000-0000-7000-8000-000000000000',
          code: 'provider_unreachable',
          actor,
          trigger: 'cron',
        });
        expect(await audit(store, 'provider.refresh_failed')).toHaveLength(1);
      });
    });
  });
});
