// WP 1-43: the instance settings and the built-in reviewer, against a real PostgreSQL 17.
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import {
  ReviewerSaveError,
  readBuiltInReviewer,
  saveBuiltInReviewer,
} from './reviewer-settings.ts';
import { readRouteCandidates } from './router.ts';
import { readSettings, SettingsError, saveSettings } from './settings.ts';
import { createStore, type Store } from './store.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh() {
  const name = `wp143_${++databases}`;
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
      external_id: '10',
      full_name: 'acme/orders',
      private: true,
      default_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const session = async (pr: number) =>
    (
      await scope
        .insertInto('pr_sessions', {
          installation_id: installation.id,
          repository_id: repository.id,
          pr_number: pr,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const sessionId = await session(7);
  const otherSessionId = await session(8);
  const thread = async (sid: string, github: string) =>
    (
      await scope
        .insertInto('session_threads', {
          session_id: sid,
          github_thread_id: github,
          created_by: 'agent',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const user = (
    await store.instance
      .insertInto('users')
      .values({ github_id: 77, login: 'owner', display_name: 'Owner' } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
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
      name: 'Ollama',
      base_url: 'https://api.example.test/v1',
      allowed_origin: 'https://api.example.test',
      secret_id: secret.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const model = async (modelId: string, over: Record<string, unknown> = {}) =>
    (
      await scope
        .insertInto('provider_models', {
          provider_id: provider.id,
          model_id: modelId,
          source: 'discovered',
          supported_endpoints: ['chat'],
          context_window: 128_000,
          ...over,
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const repositoryId = (
    await scope.selectFrom('repositories').select('id').executeTakeFirstOrThrow()
  ).id;
  return { store, orgId, sessionId, scope, user, provider, model, repositoryId };
}

const CURRENT = { probeVersion: 1, sdkVersion: 'sdk-1' };

describe.runIf(runtime)('settings and the built-in reviewer (WP 1-43)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  describe('settings', () => {
    it('is 30 days until someone saves it, and saves a change with its audit', async () => {
      const w = await fresh();
      try {
        expect(await readSettings(w.store, w.orgId)).toMatchObject({
          artefactDays: 30,
          version: null,
          updatedBy: null,
        });
        const saved = await saveSettings(
          w.store,
          { artefactDays: 7, actorUserId: w.user },
          w.orgId,
        );
        expect(saved.changed).toBe(true);
        expect(saved.settings).toMatchObject({ artefactDays: 7, version: 1, updatedBy: 'owner' });
        const again = await saveSettings(
          w.store,
          { artefactDays: 90, actorUserId: w.user },
          w.orgId,
        );
        expect(again.settings).toMatchObject({ artefactDays: 90, version: 2 });
        const audits = await w.scope
          .selectFrom('audit_events')
          .select(['before', 'after', 'actor_id'])
          .where('action', '=', 'settings.update')
          .orderBy('at')
          .orderBy('id')
          .execute();
        expect(audits.map((a) => [a.before, a.after])).toEqual([
          [{ artefact_days: 30 }, { artefact_days: 7 }],
          [{ artefact_days: 7 }, { artefact_days: 90 }],
        ]);
      } finally {
        await w.store.destroy();
      }
    });

    it('saving what is already so changes and audits nothing, including the default', async () => {
      const w = await fresh();
      try {
        expect(
          (await saveSettings(w.store, { artefactDays: 30, actorUserId: w.user }, w.orgId)).changed,
        ).toBe(false);
        await saveSettings(w.store, { artefactDays: 14, actorUserId: w.user }, w.orgId);
        expect(
          (await saveSettings(w.store, { artefactDays: 14, actorUserId: w.user }, w.orgId)).changed,
        ).toBe(false);
        expect((await readSettings(w.store, w.orgId)).version).toBe(1);
        expect(
          await w.scope
            .selectFrom('audit_events')
            .select('id')
            .where('action', '=', 'settings.update')
            .execute(),
        ).toHaveLength(1);
      } finally {
        await w.store.destroy();
      }
    });

    it('refuses a number of days outside 1 to 365, or not whole, and stores nothing', async () => {
      const w = await fresh();
      try {
        for (const days of [0, -1, 366, 1.5, Number.NaN]) {
          await expect(
            saveSettings(w.store, { artefactDays: days, actorUserId: w.user }, w.orgId),
          ).rejects.toBeInstanceOf(SettingsError);
        }
        expect((await readSettings(w.store, w.orgId)).version).toBeNull();
        for (const days of [1, 365])
          expect(
            (await saveSettings(w.store, { artefactDays: days, actorUserId: w.user }, w.orgId))
              .settings.artefactDays,
          ).toBe(days);
      } finally {
        await w.store.destroy();
      }
    });
  });

  describe('the built-in reviewer', () => {
    it('does not exist until it is saved, then has one active version naming the model and the instructions', async () => {
      const w = await fresh();
      try {
        expect(await readBuiltInReviewer(w.store, w.orgId)).toBeNull();
        const m = await w.model('llama3.1:8b');
        const saved = await saveBuiltInReviewer(
          w.store,
          { providerModelId: m, instructions: '  Prefer small functions.  ', actorUserId: w.user },
          w.orgId,
        );
        expect(saved.changed).toBe(true);
        expect(saved.reviewer).toMatchObject({
          slug: 'correctness',
          name: 'Correctness',
          status: 'active',
          versions: 1,
        });
        expect(saved.reviewer.version).toMatchObject({
          number: 1,
          instructions: 'Prefer small functions.',
          createdBy: 'owner',
        });
        expect(saved.reviewer.version?.model).toMatchObject({
          modelId: 'llama3.1:8b',
          providerName: 'Ollama',
          contextWindow: 128_000,
          status: 'available',
        });
        const audit = await w.scope
          .selectFrom('audit_events')
          .select(['before', 'after'])
          .where('action', '=', 'reviewer.version_created')
          .execute();
        expect(audit).toEqual([
          { before: null, after: { version: 1, provider_model_id: m, instructions_set: true } },
        ]);
      } finally {
        await w.store.destroy();
      }
    });

    it('a change is a new immutable version and the old one is kept; the same content again is nothing', async () => {
      const w = await fresh();
      try {
        const a = await w.model('a');
        const b = await w.model('b');
        const first = await saveBuiltInReviewer(
          w.store,
          { providerModelId: a, instructions: 'one', actorUserId: w.user },
          w.orgId,
        );
        const same = await saveBuiltInReviewer(
          w.store,
          { providerModelId: a, instructions: ' one ', actorUserId: w.user },
          w.orgId,
        );
        expect(same.changed).toBe(false);
        expect(same.reviewer.version?.id).toBe(first.reviewer.version?.id);
        const second = await saveBuiltInReviewer(
          w.store,
          { providerModelId: b, instructions: 'one', actorUserId: w.user },
          w.orgId,
        );
        expect(second.changed).toBe(true);
        expect(second.reviewer).toMatchObject({ versions: 2 });
        expect(second.reviewer.version).toMatchObject({ number: 2 });
        const third = await saveBuiltInReviewer(
          w.store,
          { providerModelId: b, instructions: null, actorUserId: w.user },
          w.orgId,
        );
        expect(third.reviewer.version).toMatchObject({ number: 3, instructions: null });
        // The first version still says what it said.
        const old = await w.scope
          .selectFrom('reviewer_versions')
          .select(['instructions', 'provider_model_id'])
          .where('id', '=', first.reviewer.version?.id as string)
          .executeTakeFirstOrThrow();
        expect(old).toEqual({ instructions: 'one', provider_model_id: a });
        expect(
          await w.scope
            .selectFrom('audit_events')
            .select('id')
            .where('action', '=', 'reviewer.version_created')
            .execute(),
        ).toHaveLength(3);
      } finally {
        await w.store.destroy();
      }
    });

    it('refuses a model that is not in a catalog, one that left it, a disabled provider, and bad instructions', async () => {
      const w = await fresh();
      try {
        const gone = await w.model('gone', { status: 'removed', removed_at: new Date() });
        const ok = await w.model('ok');
        const save = (providerModelId: string, instructions: string | null = null) =>
          saveBuiltInReviewer(
            w.store,
            { providerModelId, instructions, actorUserId: w.user },
            w.orgId,
          );
        await expect(save('00000000-0000-7000-8000-000000000000')).rejects.toMatchObject({
          code: 'model_not_found',
        });
        await expect(save(gone)).rejects.toMatchObject({ code: 'model_deprecated' });
        await expect(save(ok, 'x'.repeat(4001))).rejects.toMatchObject({
          code: 'instructions_too_long',
        });
        await expect(save(ok, 'bad\u0000text')).rejects.toMatchObject({
          code: 'instructions_invalid',
        });
        await expect(save(ok, 'bad\u001btext')).rejects.toBeInstanceOf(ReviewerSaveError);
        await w.scope
          .update('providers', { status: 'disabled' })
          .where('id', '=', w.provider.id)
          .execute();
        await expect(save(ok)).rejects.toMatchObject({ code: 'provider_disabled' });
        expect(await readBuiltInReviewer(w.store, w.orgId)).toBeNull();
        // Tabs, newlines, and ordinary Unicode are fine.
        await w.scope
          .update('providers', { status: 'active' })
          .where('id', '=', w.provider.id)
          .execute();
        expect((await save(ok, 'Line one\n\tIndented — ünïcode ✓')).changed).toBe(true);
      } finally {
        await w.store.destroy();
      }
    });
  });

  describe('the router’s default', () => {
    const candidates = (w: Awaited<ReturnType<typeof fresh>>) =>
      readRouteCandidates(w.store, w.orgId, {
        installationId: 'x',
        repositoryId: w.repositoryId,
        sessionId: w.sessionId,
        requesterLogin: 'u',
        current: CURRENT,
      } as never);

    it('a repository nobody bound uses the built-in reviewer once it is set up, and not before', async () => {
      const w = await fresh();
      try {
        expect(await candidates(w)).toEqual([]);
        const m = await w.model('m');
        await saveBuiltInReviewer(
          w.store,
          { providerModelId: m, instructions: null, actorUserId: w.user },
          w.orgId,
        );
        const [c] = await candidates(w);
        expect(c).toMatchObject({
          slug: 'correctness',
          selection: 'default',
          bindingEnabled: true,
          reviewerStatus: 'active',
          model: { ok: false, reason: 'probe_missing' },
        });
        // Once the model's capability check has passed at today's versions it can run.
        await w.scope
          .insertInto('model_probes', {
            provider_model_id: m,
            endpoint: 'chat',
            probe_version: 1,
            sdk_version: CURRENT.sdkVersion,
            status: 'passed',
            chosen_mode: 'tool',
            mode_results: JSON.stringify({ supported_endpoints: ['chat'] }),
            triggered_by: 'bind',
          } as never)
          .execute();
        expect((await candidates(w))[0]?.model).toEqual({ ok: true });
      } finally {
        await w.store.destroy();
      }
    });

    it('an explicit binding replaces the default, and an archived built-in reviewer is not used', async () => {
      const w = await fresh();
      try {
        const m = await w.model('m');
        const { reviewer } = await saveBuiltInReviewer(
          w.store,
          { providerModelId: m, instructions: null, actorUserId: w.user },
          w.orgId,
        );
        const other = (
          await w.scope
            .insertInto('reviewers', { slug: 'other', name: 'Other', role: 'x' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
        await w.scope
          .insertInto('reviewer_repo_bindings', {
            repository_id: w.repositoryId,
            reviewer_id: other,
            enabled: true,
            selection: 'default',
          } as never)
          .execute();
        expect((await candidates(w)).map((c) => c.slug)).toEqual(['other']);
        await w.scope.deleteFrom('reviewer_repo_bindings').execute();
        await w.scope
          .update('reviewers', { status: 'archived' })
          .where('id', '=', reviewer.reviewerId)
          .execute();
        expect(await candidates(w)).toEqual([]);
      } finally {
        await w.store.destroy();
      }
    });
  });
});
