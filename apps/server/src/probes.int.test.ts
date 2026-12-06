// WP 1-19a-2 through the real `app` and `worker` roles against PostgreSQL 17: the owner's probe API
// (ADR-0029; spec §2.1, §3, §7), the `provider.probe` job, and the binding gate. The provider is a
// scripted fake on loopback speaking Chat Completions. The AI SDK, the egress module, the queue, the
// master key, the store, and the routes are real.

import { Writable } from 'node:stream';
import {
  checkBindable,
  finishProbe,
  listProviderModels,
  migrate,
  refreshCatalog,
  startProbe,
} from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleEnv } from './env.ts';
import { createLogger } from './logger.ts';
import { CURRENT_PROBE_VERSIONS } from './probe-job.ts';
import { ProbeService } from './probe-service.ts';
import { addBody, GOOD, OTHER, rows, type Setup, setup, teardown } from './provider.fixture.ts';
import { type RunningWorker, startWorker } from './worker.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;

async function migratedDatabase(name: string): Promise<string> {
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
  return url.toString();
}

interface ProbeBody {
  started?: boolean;
  endpoint?: string;
  estimate?: { calls: number; expected_tokens: number; budget_tokens: number; modes: number };
  probe?: { id: string; status: string };
  code?: string;
}

describe.runIf(runtime)('capability probes through the API and the worker (WP 1-19a-2)', () => {
  let s: Setup;
  let worker: RunningWorker;
  let providerId: string;
  const lines: string[] = [];

  const probePath = (modelId: string, suffix = 'probe') =>
    `/api/v1/providers/${providerId}/models/${encodeURIComponent(modelId)}/${suffix}`;
  const history = async (modelId: string) =>
    (await s.owner.get(probePath(modelId, 'probes'))).json() as {
      binding: Record<
        string,
        {
          bindable: boolean;
          reason: string | null;
          mode: string | null;
          probe_id: string | null;
          probeable: boolean;
        }
      >;
      probes: {
        id: string;
        status: string;
        chosen_mode: string | null;
        reason: string | null;
        tokens_used: number;
        modes: { mode: string; status: string; runs: unknown[] }[];
        behaviour: unknown;
      }[];
    };
  /** Waits for the worker to finish the probe. */
  async function finished(modelId: string, id: string) {
    const deadline = Date.now() + 90_000;
    for (;;) {
      const found = (await history(modelId)).probes.find((p) => p.id === id);
      if (found !== undefined && found.status !== 'running') return found;
      if (Date.now() > deadline) throw new Error('the probe did not finish in time');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const confirm = (modelId: string, extra: Record<string, unknown> = {}) =>
    s.owner.post(probePath(modelId), { confirm: true, ...extra });

  beforeAll(async () => {
    container = await startPostgres();
    const url = await migratedDatabase('wp119a_api');
    s = await setup(url);
    s.provider.models = ['m1', 'vendor/model:v1'];
    const added = await s.owner.post('/api/v1/providers', addBody(s));
    expect(added.status, added.body).toBe(201);
    providerId = (added.json() as { id: string }).id;
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const env: RoleEnv = {
      databaseUrl: url,
      masterKey: s.booted.masterKey,
      logLevel: 'info',
      setupBind: { host: '127.0.0.1', port: 0, loopback: true },
      publicUrl: null,
      trustedProxies: null,
    };
    worker = await startWorker({ env, logger: createLogger('info', 'worker', sink) });
  }, 180_000);

  afterAll(async () => {
    await worker?.stop();
    if (s !== undefined) await teardown(s);
    await container?.stop();
  });

  it('refuses a request with no session, a stranger, and a missing CSRF token', async () => {
    expect((await s.booted.main(probePath('m1', 'probes'))).status).toBe(401);
    expect((await s.stranger.post(probePath('m1'), { confirm: true })).status).toBe(403);
    expect((await s.owner.post(probePath('m1'), { confirm: true }, { csrf: 'none' })).status).toBe(
      403,
    );
    expect(await rows(s.url, 'select id from model_probes')).toEqual([]);
    const audited = await rows<{ after: { action: string; code: string } }>(
      s.url,
      "select after from audit_events where action = 'provider.refused'",
    );
    expect(audited.map((r) => r.after)).toContainEqual({
      action: 'provider.probe',
      code: 'not_owner',
    });
  });

  it('shows the estimate first and runs nothing without a confirmation', async () => {
    const seen = s.provider.completions.length;
    const answer = await s.owner.post(probePath('m1'), {});
    expect(answer.status).toBe(200);
    const body = answer.json() as ProbeBody;
    expect(body).toMatchObject({
      started: false,
      endpoint: 'chat',
      estimate: { modes: 3, calls: 18, budget_tokens: 60_000 },
    });
    expect(body.estimate?.expected_tokens).toBeGreaterThan(0);
    expect(body.estimate?.expected_tokens).toBeLessThan(60_000);
    expect(await rows(s.url, 'select id from model_probes')).toEqual([]);
    expect(s.provider.completions.length).toBe(seen);
    const before = await history('m1');
    expect(before.binding['chat']).toMatchObject({
      bindable: false,
      reason: 'never_probed',
      probeable: true,
    });
  });

  it('finds a model whose id has a slash and a colon', async () => {
    const answer = await s.owner.post(probePath('vendor/model:v1'), {});
    expect(answer.status).toBe(200);
    expect((await s.owner.post(probePath('no-such-model'), {})).status).toBe(404);
  });

  it('runs a probe in the worker, records every mode, and opens the gate', async () => {
    const started = await confirm('m1');
    expect(started.status, started.body).toBe(202);
    const body = started.json() as ProbeBody;
    expect(body).toMatchObject({ started: true, endpoint: 'chat', probe: { status: 'running' } });
    const id = body.probe?.id as string;
    // While it runs, a second probe is refused.
    const second = await confirm('vendor/model:v1');
    if (second.status !== 202) expect((second.json() as ProbeBody).code).toBe('probe_running');

    const done = await finished('m1', id);
    // Which of the passing modes wins is decided by first-try validity and then by real latency, so
    // only the gateway's fake-clock test can pin it; here it is one of them, and the gate agrees.
    expect(done).toMatchObject({ status: 'passed', reason: null });
    expect(['tool', 'schema', 'prompt']).toContain(done.chosen_mode);
    expect(done.tokens_used).toBeGreaterThan(0);
    expect(done.modes.map((m) => [m.mode, m.status, m.runs.length])).toEqual([
      ['tool', 'passed', 6],
      ['schema', 'passed', 6],
      ['prompt', 'passed', 6],
    ]);
    const gate = (await history('m1')).binding['chat'];
    expect(gate).toMatchObject({ bindable: true, mode: done.chosen_mode, probe_id: id });

    // Only the built-in cases, and the key only as a header.
    const text = JSON.stringify(s.provider.completions);
    expect(text).not.toContain(GOOD);
    expect(text).toContain('untrusted-diff');
    const audit = await rows<{ action: string; after: Record<string, unknown> }>(
      s.url,
      "select action, after from audit_events where action in ('provider.probe_started','provider.probe_finished') order by at",
    );
    expect(audit.map((r) => r.action)).toContain('provider.probe_finished');
    expect(audit.find((r) => r.action === 'provider.probe_started')?.after).toMatchObject({
      probe_id: id,
      endpoint: 'chat',
      model_id: 'm1',
    });
    expect(audit.find((r) => r.action === 'provider.probe_finished')?.after).toMatchObject({
      status: 'passed',
      mode: done.chosen_mode,
    });
    expect(lines.join('')).not.toContain(GOOD);
    // The gate the binding code will call agrees with the API.
    const model = (await listProviderModels(s.store, providerId)).find((m) => m.modelId === 'm1');
    expect(
      await checkBindable(s.store, {
        providerModelId: model?.id as string,
        endpoint: 'chat',
        current: CURRENT_PROBE_VERSIONS,
      }),
    ).toMatchObject({ bindable: true, mode: done.chosen_mode });
  }, 120_000);

  it('records a failed probe when no mode works, and takes the gate away', async () => {
    s.provider.probe = { tool: 'invalid', schema: 'invalid', prompt: 'invalid' };
    try {
      const started = await confirm('m1');
      expect(started.status, started.body).toBe(202);
      const done = await finished('m1', (started.json() as ProbeBody).probe?.id as string);
      expect(done).toMatchObject({
        status: 'failed',
        chosen_mode: null,
        reason: 'no_passing_mode',
      });
      expect(done.modes.map((m) => m.status)).toEqual(['failed', 'failed', 'failed']);
      expect((await history('m1')).binding['chat']).toMatchObject({
        bindable: false,
        reason: 'probe_failed',
      });
    } finally {
      s.provider.probe = {};
    }
  }, 120_000);

  it('fails the probe when the provider refuses the key, with no mode run', async () => {
    s.provider.goodKey = OTHER;
    try {
      const started = await confirm('m1');
      expect(started.status, started.body).toBe(202);
      const done = await finished('m1', (started.json() as ProbeBody).probe?.id as string);
      expect(done).toMatchObject({ status: 'failed', reason: 'auth_failed' });
      expect(done.modes.every((m) => m.runs.length === 0)).toBe(true);
    } finally {
      s.provider.goodKey = GOOD;
    }
  }, 120_000);

  it('limits how often a probe may start', async () => {
    const limited = new ProbeService({
      store: s.store,
      auth: {
        requireOwner: async () => ({ user: { userId: null } }) as never,
        requireFreshOwner: async () => ({ user: { userId: null } }) as never,
        session: async () => null,
      },
      queue: { enqueueTx: async () => ({ id: 'job' }) },
      startBurst: 1,
    });
    const form = { body: { confirm: true }, origin: undefined };
    const first = await limited.probe('t', providerId, 'm1', form, {});
    expect(first).toMatchObject({ started: true });
    await expect(limited.probe('t', providerId, 'm1', form, {})).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
    });
    // Clear the row it left running, so the next test starts clean.
    const probe = (first as { probe: { id: string } }).probe;
    await finishProbe(s.store, {
      probeId: probe.id,
      status: 'failed',
      chosenMode: null,
      results: { reason: 'test' },
      reasoningShare: null,
      cacheReadSeen: null,
      tokensUsed: 0,
      reason: 'test',
    });
  });

  it('refuses a probe while another runs, and sweeps one whose worker died', async () => {
    const model = (await listProviderModels(s.store, providerId)).find((m) => m.modelId === 'm1');
    const held = await startProbe(s.store, {
      providerModelId: model?.id as string,
      endpoint: 'chat',
      ...CURRENT_PROBE_VERSIONS,
      triggeredBy: 'owner',
      actor: { type: 'user', id: null },
    });
    const refused = await confirm('m1');
    expect(refused.status).toBe(409);
    expect((refused.json() as ProbeBody).code).toBe('probe_running');
    await finishProbe(s.store, {
      probeId: held.id,
      status: 'failed',
      chosenMode: null,
      results: { reason: 'test' },
      reasoningShare: null,
      cacheReadSeen: null,
      tokensUsed: 0,
      reason: 'test',
    });
  });

  it('refuses a route the model does not offer, one that cannot be probed, a deprecated model, and a disabled provider', async () => {
    expect((await confirm('m1', { endpoint: 'messages' })).json()).toMatchObject({
      code: 'endpoint_not_offered',
    });
    await refreshCatalog(s.store, {
      providerId,
      models: [
        {
          modelId: 'm1',
          displayName: null,
          contextWindow: null,
          maxOutput: null,
          supportedEndpoints: ['chat'],
          prices: null,
          capabilities: {},
          lifecycle: 'active',
          pricingSource: null,
          enrichedFrom: null,
        },
        {
          modelId: 'vendor/model:v1',
          displayName: null,
          contextWindow: null,
          maxOutput: null,
          supportedEndpoints: ['responses'],
          prices: null,
          capabilities: {},
          lifecycle: 'active',
          pricingSource: null,
          enrichedFrom: null,
        },
      ],
      actor: { type: 'system', id: null },
      trigger: 'cron',
    });
    const responsesOnly = await confirm('vendor/model:v1');
    expect(responsesOnly.status).toBe(422);
    expect((responsesOnly.json() as ProbeBody).code).toBe('endpoint_unsupported');
    const gate = (await history('vendor/model:v1')).binding['responses'];
    expect(gate).toMatchObject({ bindable: false, probeable: false });

    await refreshCatalog(s.store, {
      providerId,
      models: [
        {
          modelId: 'vendor/model:v1',
          displayName: null,
          contextWindow: null,
          maxOutput: null,
          supportedEndpoints: ['responses'],
          prices: null,
          capabilities: {},
          lifecycle: 'active',
          pricingSource: null,
          enrichedFrom: null,
        },
      ],
      actor: { type: 'system', id: null },
      trigger: 'cron',
    });
    const deprecated = await confirm('m1');
    expect(deprecated.status).toBe(409);
    expect((deprecated.json() as ProbeBody).code).toBe('model_deprecated');

    await s.owner.patch(`/api/v1/providers/${providerId}`, { status: 'disabled' });
    const disabled = await confirm('vendor/model:v1');
    expect((disabled.json() as ProbeBody).code).toBe('provider_disabled');
  });
});
