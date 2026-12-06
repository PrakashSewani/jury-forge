// WP 1-19a-2: probe rows and the binding gate against a real PostgreSQL 17 (ADR-0029; spec §3).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import {
  checkBindable,
  findModel,
  finishProbe,
  listProbes,
  PROBE_STALE_AFTER_MS,
  ProbeModelNotFoundError,
  ProbeRunningError,
  readProbe,
  startProbe,
  sweepAbandonedProbes,
} from './probes.ts';
import {
  type CatalogEntry,
  createProvider,
  listProviderModels,
  refreshCatalog,
  setProviderStatus,
} from './providers.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databaseCount = 0;

async function freshStore(): Promise<{ store: Store; url: string }> {
  const name = `wp119a_${++databaseCount}`;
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

const entry = (modelId: string, endpoints: string[] = ['chat', 'messages']): CatalogEntry => ({
  modelId,
  displayName: null,
  contextWindow: null,
  maxOutput: null,
  supportedEndpoints: endpoints,
  prices: null,
  capabilities: {},
  lifecycle: 'active',
  pricingSource: null,
  enrichedFrom: null,
});
const actor = { type: 'user', id: null };
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };
const start = (
  store: Store,
  providerModelId: string,
  over: Partial<Parameters<typeof startProbe>[1]> = {},
) =>
  startProbe(store, {
    providerModelId,
    endpoint: 'chat',
    ...CURRENT,
    triggeredBy: 'owner',
    actor,
    ...over,
  });
const pass = (probeId: string, endpoints = ['chat', 'messages']) =>
  ({
    probeId,
    status: 'passed' as const,
    chosenMode: 'tool',
    results: { reason: null, modes: [], supported_endpoints: endpoints },
    reasoningShare: 0.4,
    cacheReadSeen: true,
    tokensUsed: 12_345,
    reason: null,
  }) satisfies Parameters<typeof finishProbe>[1];

describe.runIf(runtime)('probes and the binding gate (WP 1-19a-2)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  async function withModel<T>(
    fn: (c: { store: Store; url: string; modelId: string; providerId: string }) => Promise<T>,
    endpoints?: string[],
  ): Promise<T> {
    const { store, url } = await freshStore();
    try {
      const provider = await createProvider(store, {
        wire: 'openai_compatible',
        name: 'main',
        baseUrl: 'https://gw.example.test/v1',
        allowedOrigin: 'https://gw.example.test',
        pinnedAddresses: null,
        sealKey: null,
        models: [entry('m1', endpoints), entry('m2', endpoints)],
        actor,
      });
      const [m1] = (await listProviderModels(store, provider.id)).filter((m) => m.modelId === 'm1');
      return await fn({ store, url, modelId: (m1 as { id: string }).id, providerId: provider.id });
    } finally {
      await store.destroy();
    }
  }
  const audit = async (store: Store, action: string) =>
    store
      .forOrg(await instanceOrgId(store))
      .selectFrom('audit_events')
      .selectAll()
      .where('action', '=', action)
      .orderBy('at')
      .execute();

  it('starts a running probe with an audit row, and refuses a second while one runs', async () => {
    await withModel(async ({ store, modelId, providerId }) => {
      const probe = await start(store, modelId, {
        audit: { estimate_tokens: 27_000 },
        requestId: 'r1',
      });
      expect(probe).toMatchObject({
        status: 'running',
        endpoint: 'chat',
        probeVersion: 1,
        sdkVersion: '7.1.1',
        triggeredBy: 'owner',
        tokensUsed: 0,
        finishedAt: null,
      });
      const [row] = await audit(store, 'provider.probe_started');
      expect(row).toMatchObject({ target_id: modelId, request_id: 'r1' });
      expect(row?.after).toMatchObject({ probe_id: probe.id, estimate_tokens: 27_000 });
      // One at a time, for any model.
      const other = (await listProviderModels(store, providerId)).find((m) => m.modelId === 'm2');
      await expect(start(store, (other as { id: string }).id)).rejects.toThrow(ProbeRunningError);
      await expect(start(store, modelId)).rejects.toThrow(ProbeRunningError);
    });
  });

  it('refuses a model that is not there, and runs a job in the same transaction as the row', async () => {
    await withModel(async ({ store, modelId }) => {
      await expect(start(store, '00000000-0000-7000-8000-000000000000')).rejects.toThrow(
        ProbeModelNotFoundError,
      );
      // A failure in the job's enqueue takes the row with it.
      await expect(
        start(store, modelId, {
          inTransaction: async () => {
            throw new Error('enqueue failed');
          },
        }),
      ).rejects.toThrow('enqueue failed');
      expect(await listProbes(store, modelId)).toEqual([]);
      let enqueuedFor: string | null = null;
      const probe = await start(store, modelId, {
        inTransaction: async (_tx, started) => {
          enqueuedFor = started.id;
        },
      });
      expect(enqueuedFor).toBe(probe.id);
    });
  });

  it('only one of two simultaneous starts wins', async () => {
    await withModel(async ({ store, modelId }) => {
      const results = await Promise.allSettled([
        start(store, modelId),
        start(store, modelId),
        start(store, modelId),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results.filter((x) => x.status === 'rejected')) {
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ProbeRunningError);
      }
    });
  });

  it('finishes a running probe once, with the report and an audit row, and leaves a finished one alone', async () => {
    await withModel(async ({ store, modelId }) => {
      const probe = await start(store, modelId);
      const done = await finishProbe(store, pass(probe.id));
      expect(done).toMatchObject({
        status: 'passed',
        chosenMode: 'tool',
        reasoningShare: 0.4,
        cacheReadSeen: true,
        tokensUsed: 12_345,
      });
      expect(done?.finishedAt).toBeInstanceOf(Date);
      expect(done?.results).toMatchObject({ supported_endpoints: ['chat', 'messages'] });
      expect(await finishProbe(store, { ...pass(probe.id), tokensUsed: 1 })).toBeNull();
      expect((await readProbe(store, probe.id))?.tokensUsed).toBe(12_345);
      const [row] = await audit(store, 'provider.probe_finished');
      expect(row?.after).toEqual({
        probe_id: probe.id,
        status: 'passed',
        mode: 'tool',
        reason: null,
        tokens_used: 12_345,
      });
      // Another probe may start now.
      await start(store, modelId);
    });
  });

  it('keeps no chosen mode for a failed probe', async () => {
    await withModel(async ({ store, modelId }) => {
      const probe = await start(store, modelId);
      const done = await finishProbe(store, {
        ...pass(probe.id),
        status: 'failed',
        chosenMode: 'tool',
        reason: 'no_passing_mode',
      });
      expect(done).toMatchObject({ status: 'failed', chosenMode: null });
    });
  });

  it('fails a probe whose worker died, so it cannot block the next one', async () => {
    await withModel(async ({ store, modelId }) => {
      const probe = await start(store, modelId);
      expect(
        await sweepAbandonedProbes(store, new Date(Date.now() + PROBE_STALE_AFTER_MS - 60_000)),
      ).toBe(0);
      expect(
        await sweepAbandonedProbes(store, new Date(Date.now() + PROBE_STALE_AFTER_MS + 60_000)),
      ).toBe(1);
      const swept = await readProbe(store, probe.id);
      expect(swept).toMatchObject({ status: 'failed', chosenMode: null });
      expect(swept?.results).toMatchObject({ reason: 'abandoned' });
      const [row] = await audit(store, 'provider.probe_finished');
      expect(row?.after).toMatchObject({ reason: 'abandoned' });
      // Starting sweeps too: a stale `running` row does not refuse a new probe.
      const stale = await start(store, modelId);
      const later = new Date(Date.now() + PROBE_STALE_AFTER_MS + 120_000);
      await start(store, modelId, { at: later });
      expect((await readProbe(store, stale.id))?.status).toBe('failed');
    });
  });

  describe('the binding gate', () => {
    const gate = (store: Store, modelId: string, endpoint = 'chat', current = CURRENT) =>
      checkBindable(store, { providerModelId: modelId, endpoint, current });

    it('says why a model cannot be bound until it has a passing probe at the current versions', async () => {
      await withModel(async ({ store, modelId }) => {
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'never_probed',
        });
        const probe = await start(store, modelId);
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'probe_running',
          probeId: probe.id,
        });
        await finishProbe(store, {
          ...pass(probe.id),
          status: 'failed',
          reason: 'no_passing_mode',
        });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'probe_failed',
        });
        const second = await start(store, modelId);
        await finishProbe(store, pass(second.id));
        expect(await gate(store, modelId)).toEqual({
          bindable: true,
          probeId: second.id,
          mode: 'tool',
          reason: null,
        });
        // A probe is for one route.
        expect(await gate(store, modelId, 'messages')).toMatchObject({
          bindable: false,
          reason: 'never_probed',
        });
        // A newer probe version, or a newer SDK, needs a new probe.
        expect(await gate(store, modelId, 'chat', { ...CURRENT, probeVersion: 2 })).toMatchObject({
          bindable: false,
          reason: 'probe_stale',
        });
        expect(
          await gate(store, modelId, 'chat', { ...CURRENT, sdkVersion: '7.2.0' }),
        ).toMatchObject({ bindable: false, reason: 'probe_stale' });
      });
    });

    it('uses the latest probe: a later failure takes the pass away', async () => {
      await withModel(async ({ store, modelId }) => {
        const first = await start(store, modelId);
        await finishProbe(store, pass(first.id));
        expect((await gate(store, modelId)).bindable).toBe(true);
        const second = await start(store, modelId);
        await finishProbe(store, { ...pass(second.id), status: 'failed', reason: 'auth_failed' });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'probe_failed',
        });
      });
    });

    it('goes stale when the routes the model offers change, and refuses a route it no longer offers', async () => {
      await withModel(async ({ store, modelId, providerId }) => {
        const probe = await start(store, modelId);
        await finishProbe(store, pass(probe.id));
        expect((await gate(store, modelId)).bindable).toBe(true);
        await refreshCatalog(store, {
          providerId,
          models: [entry('m1', ['chat', 'messages', 'responses']), entry('m2')],
          actor,
          trigger: 'cron',
        });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'probe_stale',
        });
        await refreshCatalog(store, {
          providerId,
          models: [entry('m1', ['messages']), entry('m2')],
          actor,
          trigger: 'cron',
        });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'endpoint_not_supported',
        });
      });
    });

    it('refuses a deprecated model, a disabled provider, and a model that is not there', async () => {
      await withModel(async ({ store, modelId, providerId }) => {
        const probe = await start(store, modelId);
        await finishProbe(store, pass(probe.id));
        await setProviderStatus(store, { providerId, status: 'disabled', actor });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'provider_unavailable',
        });
        await setProviderStatus(store, { providerId, status: 'active', actor });
        expect((await gate(store, modelId)).bindable).toBe(true);
        await refreshCatalog(store, { providerId, models: [entry('m2')], actor, trigger: 'cron' });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'model_deprecated',
        });
        expect(await gate(store, '00000000-0000-7000-8000-000000000000')).toMatchObject({
          bindable: false,
          reason: 'model_not_found',
        });
      });
    });

    it('does not trust a pass with no record of the routes it was probed against', async () => {
      await withModel(async ({ store, modelId }) => {
        const probe = await start(store, modelId);
        await finishProbe(store, { ...pass(probe.id), results: { reason: null, modes: [] } });
        expect(await gate(store, modelId)).toMatchObject({
          bindable: false,
          reason: 'probe_stale',
        });
      });
    });
  });

  it('finds a model by the provider’s own id, ids with slashes and colons included', async () => {
    const { store } = await freshStore();
    try {
      const provider = await createProvider(store, {
        wire: 'openai_compatible',
        name: 'main',
        baseUrl: 'https://gw.example.test/v1',
        allowedOrigin: 'https://gw.example.test',
        pinnedAddresses: null,
        sealKey: null,
        models: [entry('deepseek/deepseek-v4.1-flash'), entry('llama3.1:8b')],
        actor,
      });
      expect(await findModel(store, provider.id, 'deepseek/deepseek-v4.1-flash')).toMatchObject({
        modelId: 'deepseek/deepseek-v4.1-flash',
        status: 'available',
        supportedEndpoints: ['chat', 'messages'],
      });
      expect(await findModel(store, provider.id, 'llama3.1:8b')).not.toBeNull();
      expect(await findModel(store, provider.id, 'nope')).toBeNull();
    } finally {
      await store.destroy();
    }
  });
});
