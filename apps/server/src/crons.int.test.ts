// WP 1-28 and 1-28a: the scheduled work against PostgreSQL 17, the fake GitHub, and a stub provider.
// A delivery dropped during downtime is recovered by the reconciler; a seeded stuck turn is failed and
// its Check Run completed; a model removed from a provider's list disables its reviewer and switches no
// binding; an expired artefact is deleted.
import type { ForgeAdapter } from '@jury-forge/contracts';
import { createGithubForge, createInstallationTokens } from '@jury-forge/forge';
import {
  createStore,
  instanceOrgId,
  migrate,
  type Store,
  setBinding,
  writeOriginSetting,
} from '@jury-forge/store';
import {
  type FakeGithubApi,
  requireContainerRuntime,
  type StubProvider,
  startFakeGithubApi,
  startPostgres,
  startStubProvider,
} from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CATALOG_CRON_TASK,
  catalogCronHandler,
  refreshProvider,
  STAGGER_WINDOW_SECONDS,
  staggerSeconds,
} from './catalog-refresh-job.ts';
import { reconcileDeliveryId, reconcileLabels } from './reconciler.ts';
import { runRetention } from './retention.ts';
import { startReview } from './review-start.ts';
import { DEFAULT_STUCK_AFTER_MS, sweepStuckTurns } from './stuck-sweep.ts';
import { triggerListener } from './trigger-gate.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };
const SHA = '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c';
const SHA2 = 'c'.repeat(40);
const BOT = 'jury-forge[bot]';
const SELF = { appId: 9001, slug: 'jury-forge' };
const LABEL = 'jury:pr-review';

interface World {
  store: Store;
  orgId: string;
  api: FakeGithubApi;
  forge: ForgeAdapter;
  installationId: string;
  repositoryId: string;
  providerId: string;
  modelId: string;
  reviewerId: string;
  /** A labelled pull request, as GitHub has it, with the user who applied the label. */
  label: (number: number, over?: { sha?: string; by?: string; role?: string | null }) => void;
  reconcile: (forgeFor?: () => Promise<ForgeAdapter | null>) => ReturnType<typeof reconcileLabels>;
  stop: () => Promise<void>;
}

async function world(over: { bind?: boolean } = {}): Promise<World> {
  const name = `wp128_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 10 });
  const orgId = await instanceOrgId(store);
  await writeOriginSetting(store, {
    url: 'https://jury.example.com',
    tlsMode: 'caddy',
    expectedVersion: null,
    actor: { type: 'system' },
  });
  const scope = store.forOrg(orgId);
  const installation = await scope
    .insertInto('installations', {
      forge: 'github',
      base_url: 'https://github.com',
      external_id: '11',
      account_login: 'acme',
      account_type: 'organization',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const repository = await scope
    .insertInto('repositories', {
      installation_id: installation.id,
      external_id: '4242',
      full_name: 'acme/orders',
      private: true,
      default_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const secret = await scope
    .insertInto('secrets', {
      kind: 'provider_api_key',
      ciphertext: Buffer.from('c'),
      wrapped_dek: Buffer.from('d'),
      key_id: 'k1',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const provider = await scope
    .insertInto('providers', {
      kind: 'openai_compatible',
      name: 'p',
      base_url: 'https://api.example.test/v1',
      allowed_origin: 'https://api.example.test',
      secret_id: secret.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const model = await scope
    .insertInto('provider_models', {
      provider_id: provider.id,
      model_id: 'm',
      source: 'discovered',
      supported_endpoints: ['chat'],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await scope
    .insertInto('model_probes', {
      provider_model_id: model.id,
      endpoint: 'chat',
      probe_version: 1,
      sdk_version: CURRENT.sdkVersion,
      status: 'passed',
      chosen_mode: 'tool',
      mode_results: JSON.stringify({ supported_endpoints: ['chat'] }),
      triggered_by: 'bind',
    })
    .execute();
  const reviewer = await scope
    .insertInto('reviewers', { slug: 'correctness', name: 'Correctness', role: 'correctness' })
    .returning('id')
    .executeTakeFirstOrThrow();
  await scope
    .insertInto('reviewer_versions', {
      reviewer_id: reviewer.id,
      version: 1,
      prompt_hash: 'h',
      model_role: 'reasoning',
      provider_model_id: model.id,
      content_hash: 'c',
      activated_at: new Date(),
    })
    .execute();
  if (over.bind !== false) {
    await setBinding(store, {
      repositoryId: repository.id,
      reviewerId: reviewer.id,
      selection: 'required',
      enabled: true,
      actor: { type: 'system', id: null },
    });
  }

  const api = await startFakeGithubApi('acme', 'orders');
  const tokens = createInstallationTokens({ jwt: async () => 'jwt', fetch, apiBase: api.url });
  const forge = createGithubForge({ fetch, tokens, apiBase: api.url });
  const forgeFor = async () => forge;
  const listener = triggerListener(
    {
      store,
      forgeFor,
      selfIdentity: async () => SELF,
      onAdmitted: async (admitted) => {
        await startReview(
          { store, current: CURRENT, forgeFor, botLogin: async () => BOT, sleep: async () => {} },
          orgId,
          admitted,
        );
      },
    },
    async () => orgId,
  );
  return {
    store,
    orgId,
    api,
    forge,
    installationId: installation.id,
    repositoryId: repository.id,
    providerId: provider.id,
    modelId: model.id,
    reviewerId: reviewer.id,
    label: (number, o = {}) => {
      const by = o.by ?? 'writer';
      api.addPull({ number, headSha: o.sha ?? SHA, labels: [LABEL] });
      api.labelEvents.push({
        pull: number,
        label: LABEL,
        actor: { login: by, type: 'User', id: 100 + number },
      });
      if (o.role !== null) api.roles.set(by, o.role ?? 'write');
    },
    reconcile: (f) => reconcileLabels({ store, forgeFor: f ?? forgeFor, listener }, orgId),
    stop: async () => {
      await api.stop();
      await store.destroy();
    },
  };
}

const turns = (w: World) =>
  w.store.forOrg(w.orgId).selectFrom('session_turns').selectAll().execute();
const refusals = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select('after')
    .where('action', '=', 'trigger.refused')
    .execute();

beforeAll(async () => {
  container = await startPostgres();
}, 120_000);
afterAll(async () => {
  await container?.stop();
});

describe.runIf(runtime)('the reconciler (WP 1-28)', () => {
  it('recovers a label whose delivery was dropped: the turn, the Check Run, and the comment', async () => {
    const w = await world();
    try {
      w.label(7);
      const result = await w.reconcile();
      expect(result).toMatchObject({
        repositories: 1,
        labelled: 1,
        recovered: 1,
        skipped: 0,
        failed: 0,
      });
      const all = await turns(w);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ trigger: 'label', actor_login: 'writer', status: 'queued' });
      expect(((all[0]?.config_snapshot ?? {}) as { delivery_id?: string }).delivery_id).toBe(
        reconcileDeliveryId(11, 4242, 7, SHA),
      );
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.checkRuns[0]).toMatchObject({ head_sha: SHA, status: 'queued' });
      expect(w.api.comments).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('does not repeat what was handled: a second tick, and a request a webhook already made', async () => {
    const w = await world();
    try {
      w.label(7);
      await w.reconcile();
      const writes = () =>
        w.api.requests.filter((r) => r.method !== 'GET' && !r.path.includes('access_tokens'))
          .length;
      const before = writes();
      expect(await w.reconcile()).toMatchObject({ labelled: 1, recovered: 0, skipped: 1 });
      expect(await turns(w)).toHaveLength(1);
      expect(writes()).toBe(before);
    } finally {
      await w.stop();
    }
  });

  it('reconciles a new commit under a label that is still on', async () => {
    const w = await world();
    try {
      w.label(7);
      await w.reconcile();
      const pull = w.api.pulls.get(7);
      if (pull === undefined) throw new Error('the pull request is missing');
      pull.headSha = SHA2;
      expect(await w.reconcile()).toMatchObject({ recovered: 1 });
      expect(await turns(w)).toHaveLength(2);
      expect(w.api.checkRuns.map((c) => c['head_sha']).sort()).toEqual([SHA, SHA2].sort());
    } finally {
      await w.stop();
    }
  });

  it('judges the labeler as a live request is: no write access means nothing starts, and one audit row however many ticks', async () => {
    const w = await world();
    try {
      w.label(7, { by: 'reader', role: 'read' });
      for (let i = 0; i < 3; i += 1) await w.reconcile();
      expect(await turns(w)).toEqual([]);
      expect(w.api.checkRuns).toEqual([]);
      const rows = await refusals(w);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.after).toMatchObject({
        reason: 'no_write_access',
        actor: 'reader',
        delivery: reconcileDeliveryId(11, 4242, 7, SHA),
      });
    } finally {
      await w.stop();
    }
  });

  it('starts nothing when the host does not say who applied the label', async () => {
    const w = await world();
    try {
      w.api.addPull({ number: 7, headSha: SHA, labels: [LABEL] });
      const result = await w.reconcile();
      expect(result).toMatchObject({ recovered: 0, failed: 1 });
      expect(await turns(w)).toEqual([]);
    } finally {
      await w.stop();
    }
  });

  it('leaves unlabelled and closed pull requests alone', async () => {
    const w = await world();
    try {
      w.api.addPull({ number: 7, headSha: SHA });
      w.api.addPull({ number: 8, headSha: SHA, labels: [LABEL], state: 'closed' });
      expect(await w.reconcile()).toMatchObject({ labelled: 0, recovered: 0 });
      expect(await turns(w)).toEqual([]);
    } finally {
      await w.stop();
    }
  });

  it('with no reviewer bound, a recovered request gets the configuration fallback once, not every tick', async () => {
    const w = await world({ bind: false });
    try {
      w.label(7);
      await w.reconcile();
      await w.reconcile();
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.checkRuns[0]).toMatchObject({ conclusion: 'action_required' });
      expect(await turns(w)).toEqual([]);
      const audits = await w.store
        .forOrg(w.orgId)
        .selectFrom('audit_events')
        .select('id')
        .where('action', '=', 'router.fallback')
        .execute();
      expect(audits).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('one repository that cannot be read does not stop the others, and nothing runs before the App exists', async () => {
    const w = await world();
    try {
      const second = await w.store
        .forOrg(w.orgId)
        .insertInto('repositories', {
          installation_id: w.installationId,
          external_id: '4300',
          full_name: 'acme/billing',
          private: true,
          default_branch: 'main',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      expect(second.id).toBeTruthy();
      w.label(7);
      w.api.fail({ match: 'GET /repos/acme/billing/issues', status: 404 });
      // The fake serves one repository; the second name is answered 404 by the failure rule.
      const result = await w.reconcile();
      expect(result.repositories).toBe(2);
      expect(result.recovered).toBe(1);
      expect(result.failed).toBe(1);
      expect(await w.reconcile(async () => null)).toEqual({
        repositories: 0,
        labelled: 0,
        recovered: 0,
        skipped: 0,
        failed: 0,
      });
    } finally {
      await w.stop();
    }
  });
});

describe.runIf(runtime)('the stuck-turn sweep (WP 1-28a)', () => {
  async function stuck(w: World, minutesAgo: number, status: 'running' | 'queued' = 'running') {
    w.label(7);
    await w.reconcile();
    const [turn] = await turns(w);
    await w.store
      .forOrg(w.orgId)
      .update('session_turns', {
        status,
        started_at: status === 'running' ? new Date(Date.now() - minutesAgo * 60_000) : null,
      })
      .where('id', '=', turn?.id as string)
      .execute();
    return turn?.id as string;
  }
  const sweep = (w: World) =>
    sweepStuckTurns(
      {
        store: w.store,
        forgeFor: async () => w.forge,
        botLogin: async () => BOT,
        sleep: async () => {},
      },
      w.orgId,
    );

  it('fails a turn that has run too long, completes its Check Run with the remedy, and edits the comment', async () => {
    const w = await world();
    try {
      const id = await stuck(w, 25);
      const swept = await sweep(w);
      expect(swept.map((t) => t.turnId)).toEqual([id]);
      const [turn] = await turns(w);
      expect(turn).toMatchObject({ status: 'failed', stop_reason: 'stuck' });
      expect(turn?.finished_at).not.toBeNull();
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.checkRuns[0]).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: {
          title: 'Jury Forge: review failed',
          summary: 'The review stopped responding. Request the review again.',
        },
      });
      expect(w.api.comments[0]?.body).toContain('## Jury Forge review failed');
      const audit = await w.store
        .forOrg(w.orgId)
        .selectFrom('audit_events')
        .select('after')
        .where('action', '=', 'turn.stuck')
        .execute();
      expect(audit).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('leaves a turn that is not old enough, and one that has not started, and does nothing twice', async () => {
    const w = await world();
    try {
      await stuck(w, 5);
      expect(await sweep(w)).toEqual([]);
      expect((await turns(w))[0]?.status).toBe('running');
      const w2 = await world();
      try {
        await stuck(w2, 0, 'queued');
        expect(await sweep(w2)).toEqual([]);
      } finally {
        await w2.stop();
      }
      // Past the threshold it fails once; a second sweep finds nothing and posts nothing more.
      await w.store
        .forOrg(w.orgId)
        .update('session_turns', {
          started_at: new Date(Date.now() - (DEFAULT_STUCK_AFTER_MS + 60_000)),
        })
        .execute();
      expect(await sweep(w)).toHaveLength(1);
      const writes = w.api.requests.filter((r) => r.method !== 'GET').length;
      expect(await sweep(w)).toEqual([]);
      expect(w.api.requests.filter((r) => r.method !== 'GET').length).toBe(writes);
    } finally {
      await w.stop();
    }
  });

  it('fails the turn even when its Check Run cannot be reached, and honours a different threshold', async () => {
    const w = await world();
    try {
      await stuck(w, 25);
      w.api.fail({ match: 'PATCH /repos/acme/orders/check-runs', status: 503 });
      const swept = await sweepStuckTurns(
        {
          store: w.store,
          forgeFor: async () => w.forge,
          botLogin: async () => BOT,
          sleep: async () => {},
          thresholdMs: 10 * 60_000,
        },
        w.orgId,
      );
      expect(swept).toHaveLength(1);
      expect((await turns(w))[0]).toMatchObject({ status: 'failed', stop_reason: 'stuck' });
    } finally {
      await w.stop();
    }
  });
});

describe.runIf(runtime)('the catalogue refresh and retention (WP 1-28a)', () => {
  it('staggers each provider across the hour, the same way every day', () => {
    const ids = Array.from(
      { length: 50 },
      (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`,
    );
    const offsets = ids.map(staggerSeconds);
    expect(offsets.every((s) => s >= 0 && s < STAGGER_WINDOW_SECONDS)).toBe(true);
    expect(new Set(offsets).size).toBeGreaterThan(40);
    expect(ids.map(staggerSeconds)).toEqual(offsets);
  });

  it('the daily tick queues one staggered refresh for each live provider, and none for a disabled one', async () => {
    const w = await world();
    try {
      const scope = w.store.forOrg(w.orgId);
      const secret = await scope
        .insertInto('secrets', {
          kind: 'provider_api_key',
          ciphertext: Buffer.from('c'),
          wrapped_dek: Buffer.from('d'),
          key_id: 'k1',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const off = await scope
        .insertInto('providers', {
          kind: 'openai_compatible',
          name: 'off',
          base_url: 'https://o.example.test/v1',
          allowed_origin: 'https://o.example.test',
          secret_id: secret.id,
          status: 'disabled',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const queued: {
        task: string;
        payload: Record<string, unknown>;
        runAt?: Date;
        serialKey?: string;
        coalesce?: boolean;
      }[] = [];
      const now = Date.now();
      await catalogCronHandler({
        store: w.store,
        queue: {
          enqueue: async (spec) => {
            queued.push(spec as never);
            return { id: 'x' };
          },
        },
        now: () => now,
      })(
        { scheduledAt: new Date().toISOString(), backfilled: false },
        { attempt: 1, jobId: 'j', signal: new AbortController().signal },
      );
      expect(CATALOG_CRON_TASK).toBe('cron:catalog-refresh');
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        task: 'provider.refresh',
        payload: { provider_id: w.providerId, org_id: w.orgId },
        serialKey: `provider:${w.providerId}:refresh`,
        coalesce: true,
      });
      expect(queued[0]?.runAt?.getTime()).toBe(now + staggerSeconds(w.providerId) * 1000);
      expect(queued.some((q) => q.payload['provider_id'] === off.id)).toBe(false);
    } finally {
      await w.stop();
    }
  });

  describe('against a provider that lists models', () => {
    let stub: StubProvider;
    beforeAll(async () => {
      stub = await startStubProvider({ models: ['kept'] });
    });
    afterAll(async () => {
      await stub.stop();
    });

    async function local(w: World, base: string = stub.url) {
      const scope = w.store.forOrg(w.orgId);
      const origin = new URL(base).origin;
      const provider = await scope
        .insertInto('providers', {
          kind: 'local',
          name: 'local',
          base_url: `${origin}/v1`,
          allowed_origin: origin,
          pinned_addresses: ['127.0.0.1'],
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const model = await scope
        .insertInto('provider_models', {
          provider_id: provider.id,
          model_id: 'old-model',
          source: 'discovered',
          supported_endpoints: ['chat'],
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await scope
        .insertInto('provider_models', {
          provider_id: provider.id,
          model_id: 'kept',
          source: 'discovered',
          supported_endpoints: ['chat'],
        })
        .execute();
      return { providerId: provider.id, modelId: model.id };
    }

    it('a model that left the list disables its reviewer and switches no binding', async () => {
      const w = await world();
      try {
        const { providerId, modelId } = await local(w);
        // The reviewer's active version names the model that is about to leave.
        await w.store
          .forOrg(w.orgId)
          .update('reviewer_versions', { provider_model_id: modelId })
          .where('reviewer_id', '=', w.reviewerId)
          .execute();
        const bindingBefore = await w.store
          .forOrg(w.orgId)
          .selectFrom('reviewer_repo_bindings')
          .selectAll()
          .executeTakeFirstOrThrow();
        const result = await refreshProvider(
          { store: w.store, masterKey: {} as never },
          providerId,
        );
        expect(result?.removed).toEqual(['old-model']);
        expect(result?.affectedReviewers.map((r) => r.slug)).toEqual(['correctness']);
        const reviewer = await w.store
          .forOrg(w.orgId)
          .selectFrom('reviewers')
          .select('status')
          .where('id', '=', w.reviewerId)
          .executeTakeFirstOrThrow();
        expect(reviewer.status).toBe('configuration_error');
        const model = await w.store
          .forOrg(w.orgId)
          .selectFrom('provider_models')
          .select('status')
          .where('id', '=', modelId)
          .executeTakeFirstOrThrow();
        expect(model.status).toBe('removed');
        // The binding is as it was: nothing was switched to another reviewer or model.
        const bindingAfter = await w.store
          .forOrg(w.orgId)
          .selectFrom('reviewer_repo_bindings')
          .selectAll()
          .executeTakeFirstOrThrow();
        expect({ ...bindingAfter, updated_at: null }).toEqual({
          ...bindingBefore,
          updated_at: null,
        });
        const version = await w.store
          .forOrg(w.orgId)
          .selectFrom('reviewer_versions')
          .select('provider_model_id')
          .where('reviewer_id', '=', w.reviewerId)
          .executeTakeFirstOrThrow();
        expect(version.provider_model_id).toBe(modelId);
      } finally {
        await w.stop();
      }
    });

    it('a provider that cannot be reached keeps its catalogue and is marked degraded', async () => {
      const w = await world();
      try {
        // A server that was there and is not: the catalogue call cannot connect.
        const gone = await startStubProvider();
        const goneUrl = gone.url;
        await gone.stop();
        const { providerId } = await local(w, goneUrl);
        expect(
          await refreshProvider({ store: w.store, masterKey: {} as never }, providerId),
        ).toBeNull();
        const provider = await w.store
          .forOrg(w.orgId)
          .selectFrom('providers')
          .select(['status', 'last_refresh_error'])
          .where('id', '=', providerId)
          .executeTakeFirstOrThrow();
        expect(provider.status).toBe('degraded');
        expect(provider.last_refresh_error).not.toBeNull();
        const kept = await w.store
          .forOrg(w.orgId)
          .selectFrom('provider_models')
          .select('status')
          .where('provider_id', '=', providerId)
          .execute();
        expect(kept.every((m) => m.status === 'available')).toBe(true);
      } finally {
        await w.stop();
      }
    });
  });

  it('retention deletes an expired artefact, keeps a live one, and cleans the queue', async () => {
    const w = await world();
    try {
      const scope = w.store.forOrg(w.orgId);
      const make = (expires: Date, tag: string) =>
        scope
          .insertInto('artefacts', {
            kind: 'webhook_payload',
            bytes: Buffer.from(tag),
            size: tag.length,
            sha256: Buffer.alloc(32, tag.length),
            redacted: true,
            expires_at: expires,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
      const old = await make(new Date(Date.now() - 60_000), 'old');
      const live = await make(new Date(Date.now() + 86_400_000), 'live');
      let cleaned = 0;
      const out = await runRetention({
        store: w.store,
        queue: {
          cleanup: async () => {
            cleaned += 1;
          },
        },
      });
      expect(out.artefacts).toBe(1);
      expect(cleaned).toBe(1);
      const left = await scope.selectFrom('artefacts').select('id').execute();
      expect(left.map((r) => r.id)).toEqual([live.id]);
      expect(left.some((r) => r.id === old.id)).toBe(false);
    } finally {
      await w.stop();
    }
  });
});
