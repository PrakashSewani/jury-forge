// WP 1-26a exit: the router against PostgreSQL 17. No binding gives the configuration fallback and no
// turn; an unavailable required reviewer means no review; the timeline shows why. Reviewers, models,
// providers, and probes are rows in the catalogue, read the way the product reads them.

import { intentOf, type WebhookIntent } from '@jury-forge/domain';
import { createStore, instanceOrgId, migrate, type Store, setBinding } from '@jury-forge/store';
import { githubPayloads as p, requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admitReview, FALLBACK_REASON } from './admit-review.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };

interface World {
  store: Store;
  orgId: string;
  repositoryId: string;
  installationId: string;
  providerId: string;
  /** A model with a passing probe at the current versions. */
  goodModel: string;
  /** A model nobody has probed. */
  unprobedModel: string;
  reviewer: (
    slug: string,
    over?: { versions?: 'active' | 'none'; model?: string | null; status?: string },
  ) => Promise<string>;
  admit: (over?: { login?: string; via?: 'label' | 'check_run' }) => ReturnType<typeof admitReview>;
}

async function world(): Promise<World> {
  const name = `wp126a_${++databases}`;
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
  const model = async (modelId: string) =>
    (
      await scope
        .insertInto('provider_models', {
          provider_id: provider.id,
          model_id: modelId,
          source: 'discovered',
          supported_endpoints: ['chat'],
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const goodModel = await model('good');
  const unprobedModel = await model('unprobed');
  await scope
    .insertInto('model_probes', {
      provider_model_id: goodModel,
      endpoint: 'chat',
      probe_version: CURRENT.probeVersion,
      sdk_version: CURRENT.sdkVersion,
      status: 'passed',
      chosen_mode: 'tool',
      mode_results: JSON.stringify({ supported_endpoints: ['chat'] }),
      triggered_by: 'bind',
    })
    .execute();

  const reviewer: World['reviewer'] = async (slug, over = {}) => {
    const row = await scope
      .insertInto('reviewers', {
        slug,
        name: slug,
        role: slug,
        status: (over.status ?? 'active') as 'active',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if ((over.versions ?? 'active') === 'active') {
      await scope
        .insertInto('reviewer_versions', {
          reviewer_id: row.id,
          version: 1,
          prompt_hash: 'h',
          model_role: 'reasoning',
          provider_model_id: over.model === undefined ? goodModel : over.model,
          content_hash: `c-${slug}`,
          activated_at: new Date(),
        })
        .execute();
    }
    return row.id;
  };

  return {
    store,
    orgId,
    repositoryId: repository.id,
    installationId: installation.id,
    providerId: provider.id,
    goodModel,
    unprobedModel,
    reviewer,
    admit: (over = {}) =>
      admitReview({ store, current: CURRENT }, orgId, {
        untrusted: false,
        intent: intentOf(
          over.via === 'check_run' ? 'check_run' : 'pull_request',
          over.via === 'check_run'
            ? {
                ...p.checkRunRequestedAction('review'),
                sender: { login: over.login ?? 'writer', id: 1, type: 'User' },
              }
            : p.pullRequestEvent('labeled', {
                label: 'jury:pr-review',
                sender: { login: over.login ?? 'writer', id: 1, type: 'User' },
              }),
        ) as Extract<WebhookIntent, { kind: 'review_requested' }>,
      }),
  };
}

const bind = (
  w: World,
  reviewerId: string,
  selection: 'required' | 'default' = 'required',
  enabled = true,
) =>
  setBinding(w.store, {
    repositoryId: w.repositoryId,
    reviewerId,
    selection,
    enabled,
    actor: { type: 'system', id: null },
  });
const turns = (w: World) =>
  w.store.forOrg(w.orgId).selectFrom('session_turns').selectAll().execute();
const sessions = (w: World) =>
  w.store.forOrg(w.orgId).selectFrom('pr_sessions').selectAll().execute();
const audits = (w: World, action: string) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select(['action', 'after'])
    .where('action', '=', action)
    .execute();

describe.runIf(runtime)('the router and its fallbacks (WP 1-26a)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('with no binding: the configuration fallback, a session that says so, and no turn', async () => {
    const w = await world();
    try {
      await w.reviewer('correctness');
      const result = await w.admit();
      expect(result).toMatchObject({ outcome: 'fallback', fallback: 'no_bindings', entries: [] });
      expect(await turns(w)).toEqual([]);
      const [session] = await sessions(w);
      expect(session).toMatchObject({
        pr_number: 7,
        needs_human_reason: FALLBACK_REASON.no_bindings,
      });
      expect((await audits(w, 'router.fallback'))[0]?.after).toMatchObject({
        fallback: 'no_bindings',
        requested_by: 'writer',
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('a disabled binding is no binding', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'), 'required', false);
      expect(await w.admit()).toMatchObject({ outcome: 'fallback', fallback: 'no_bindings' });
      expect(await turns(w)).toEqual([]);
    } finally {
      await w.store.destroy();
    }
  });

  type Over = { versions?: 'active' | 'none'; model?: string | null | 'UNPROBED'; status?: string };
  it.each<[string, Over, string]>([
    ['has no active version', { versions: 'none' }, 'no_active_version'],
    ['has no model', { model: null }, 'no_model'],
    ['has a model nobody probed', { model: 'UNPROBED' }, 'probe_missing'],
    ['was archived after it was bound', { status: 'archived' }, 'reviewer_archived'],
    [
      'was found misconfigured after it was bound',
      { status: 'configuration_error' },
      'reviewer_misconfigured',
    ],
  ])(
    'a required reviewer that %s means no review, and the session says why',
    async (_name, over, reason) => {
      const w = await world();
      try {
        const { status, model, ...rest } = over;
        const id = await w.reviewer('correctness', {
          ...rest,
          ...(model === undefined ? {} : { model: model === 'UNPROBED' ? w.unprobedModel : model }),
        });
        await bind(w, id);
        if (status !== undefined) {
          await w.store
            .forOrg(w.orgId)
            .update('reviewers', { status: status as 'archived' })
            .where('id', '=', id)
            .execute();
        }
        const result = await w.admit();
        expect(result).toMatchObject({ outcome: 'fallback', fallback: 'required_unavailable' });
        expect(result.outcome === 'fallback' && result.entries[0]).toMatchObject({
          slug: 'correctness',
          decision: 'skip',
          reason,
        });
        expect(await turns(w)).toEqual([]);
        expect((await sessions(w))[0]?.needs_human_reason).toBe(
          FALLBACK_REASON.required_unavailable,
        );
      } finally {
        await w.store.destroy();
      }
    },
  );

  it('a removed model and a disabled provider each mean the reviewer cannot run', async () => {
    const w = await world();
    try {
      const id = await w.reviewer('correctness');
      await bind(w, id);
      await w.store
        .forOrg(w.orgId)
        .update('provider_models', { status: 'removed', removed_at: new Date() })
        .where('id', '=', w.goodModel)
        .execute();
      expect(await w.admit()).toMatchObject({
        outcome: 'fallback',
        entries: [{ reason: 'model_unavailable' }],
      });
      await w.store
        .forOrg(w.orgId)
        .update('provider_models', { status: 'available', removed_at: null })
        .where('id', '=', w.goodModel)
        .execute();
      await w.store
        .forOrg(w.orgId)
        .update('providers', { status: 'disabled', deleted_at: new Date() })
        .where('id', '=', w.providerId)
        .execute();
      expect(await w.admit()).toMatchObject({
        outcome: 'fallback',
        entries: [{ reason: 'model_unavailable' }],
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('a stale probe is as good as none', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'));
      const result = await admitReview(
        { store: w.store, current: { probeVersion: 2, sdkVersion: '7.1.1' } },
        w.orgId,
        {
          untrusted: false,
          intent: intentOf(
            'pull_request',
            p.pullRequestEvent('labeled', { label: 'jury:pr-review' }),
          ) as Extract<WebhookIntent, { kind: 'review_requested' }>,
        },
      );
      expect(result).toMatchObject({
        outcome: 'fallback',
        fallback: 'required_unavailable',
        entries: [{ reason: 'probe_missing' }],
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('a runnable required reviewer gets a turn whose snapshot says who runs and why, and clears an old fallback', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'));
      // An earlier request had no reviewer: the session was marked.
      await w.store
        .forOrg(w.orgId)
        .insertInto('pr_sessions', {
          installation_id: w.installationId,
          repository_id: w.repositoryId,
          pr_number: 7,
          needs_human_reason: 'no_reviewer_bound',
        })
        .execute();
      const result = await w.admit({ via: 'check_run', login: 'maint' });
      expect(result.outcome).toBe('turn');
      const [turn] = await turns(w);
      expect(turn).toMatchObject({
        status: 'queued',
        trigger: 'check_run',
        intent: 'review',
        actor_login: 'maint',
        generation: 0,
      });
      const snapshot = turn?.config_snapshot as {
        untrusted: boolean;
        reviewers: { slug: string }[];
        route: { slug: string; decision: string; reason: string | null }[];
      };
      expect(snapshot.untrusted).toBe(false);
      expect(snapshot.reviewers.map((r) => r.slug)).toEqual(['correctness']);
      expect(snapshot.route).toEqual([
        expect.objectContaining({ slug: 'correctness', decision: 'run', reason: null }),
      ]);
      expect((await sessions(w))[0]?.needs_human_reason).toBeNull();
      expect(await audits(w, 'router.routed')).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('an unavailable default reviewer is skipped with its reason while the rest run; a required one blocks the lot', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'));
      const style = await w.reviewer('style', { versions: 'none' });
      await bind(w, style, 'default');
      const ran = await w.admit();
      expect(
        ran.outcome === 'turn' && ran.entries.map((e) => [e.slug, e.decision, e.reason]),
      ).toEqual([
        ['correctness', 'run', null],
        ['style', 'skip', 'no_active_version'],
      ]);

      const w2 = await world();
      try {
        await bind(w2, await w2.reviewer('security', { versions: 'none' }));
        await bind(w2, await w2.reviewer('docs'), 'default');
        const blocked = await w2.admit();
        expect(
          blocked.outcome === 'fallback' &&
            blocked.entries.map((e) => [e.slug, e.decision, e.reason]),
        ).toEqual([
          ['security', 'skip', 'no_active_version'],
          ['docs', 'skip', 'blocked_by_required'],
        ]);
        expect(await turns(w2)).toEqual([]);
      } finally {
        await w2.store.destroy();
      }
    } finally {
      await w.store.destroy();
    }
  });

  it('a used-up blocking budget stops the review; a warning budget does not', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'));
      const scope = w.store.forOrg(w.orgId);
      await scope
        .insertInto('budgets', {
          scope_type: 'repo',
          scope_id: w.repositoryId,
          period: 'day',
          token_limit: 1000,
          action: 'warn',
        })
        .execute();
      await scope
        .insertInto('usage_rollups', {
          scope_type: 'repo',
          scope_id: w.repositoryId,
          period_start: new Date(),
          tokens: 5000,
        })
        .execute();
      expect((await w.admit()).outcome).toBe('turn');
      await scope
        .insertInto('budgets', {
          scope_type: 'repo',
          scope_id: w.repositoryId,
          period: 'day',
          token_limit: 1000,
          action: 'block',
        })
        .execute();
      const result = await w.admit();
      expect(result).toMatchObject({
        outcome: 'fallback',
        fallback: 'required_unavailable',
        entries: [{ reason: 'budget_exhausted' }],
      });
    } finally {
      await w.store.destroy();
    }
  });

  it('keeps one session for a pull request, a turn for each request, and refuses what it does not know', async () => {
    const w = await world();
    try {
      await bind(w, await w.reviewer('correctness'));
      await w.admit();
      await w.admit();
      expect(await sessions(w)).toHaveLength(1);
      expect(await turns(w)).toHaveLength(2);
      const unknown = await admitReview({ store: w.store, current: CURRENT }, w.orgId, {
        untrusted: false,
        intent: {
          ...(intentOf(
            'pull_request',
            p.pullRequestEvent('labeled', { label: 'jury:pr-review' }),
          ) as Extract<WebhookIntent, { kind: 'review_requested' }>),
          installationId: 999,
        },
      });
      expect(unknown).toEqual({ outcome: 'unknown_repository' });
    } finally {
      await w.store.destroy();
    }
  });

  it('writes a binding with its audit row, updates it in place, and refuses an archived reviewer', async () => {
    const w = await world();
    try {
      const id = await w.reviewer('correctness');
      const created = await bind(w, id, 'default');
      expect(created.created).toBe(true);
      const updated = await bind(w, id, 'required');
      expect(updated).toMatchObject({ created: false, bindingId: created.bindingId });
      expect(await audits(w, 'binding.create')).toHaveLength(1);
      expect((await audits(w, 'binding.update'))[0]?.after).toMatchObject({
        selection: 'required',
        enabled: true,
      });
      const archived = await w.reviewer('old', { status: 'archived' });
      await expect(bind(w, archived)).rejects.toThrow('archived');
    } finally {
      await w.store.destroy();
    }
  });
});
