// WP 1-43: the reviewer and settings API, through the real app and database (v1-ui: Reviewers and Settings).
import { instanceOrgId, migrate } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN } from './github.fixture.ts';
import { rows, type Setup, setup as setupAt, teardown } from './provider.fixture.ts';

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

/** Two providers: one live with an available and a removed model, one disabled. Returns the ids the tests use. */
async function seed(s: Setup) {
  const orgId = await instanceOrgId(s.store);
  const scope = s.store.forOrg(orgId);
  const secret = () =>
    scope
      .insertInto('secrets', {
        kind: 'provider_api_key',
        ciphertext: Buffer.from('c'),
        wrapped_dek: Buffer.from('d'),
        key_id: 'k1',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const provider = (name: string, status: string, secretId: string) =>
    scope
      .insertInto('providers', {
        kind: 'openai_compatible',
        name,
        base_url: 'https://api.example.test/v1',
        allowed_origin: 'https://api.example.test',
        secret_id: secretId,
        status,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
  const live = await provider('Ollama', 'active', (await secret()).id);
  const off = await provider('Old', 'disabled', (await secret()).id);
  const model = (providerId: string, modelId: string, over: Record<string, unknown> = {}) =>
    scope
      .insertInto('provider_models', {
        provider_id: providerId,
        model_id: modelId,
        source: 'discovered',
        supported_endpoints: ['chat'],
        context_window: 128_000,
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
  return {
    good: (await model(live.id, 'llama3.1:8b')).id,
    better: (await model(live.id, 'qwen3:32b')).id,
    removed: (await model(live.id, 'gone', { status: 'removed', removed_at: new Date() })).id,
    ofDisabled: (await model(off.id, 'hidden')).id,
  };
}

interface ReviewerBody {
  reviewer: null | {
    name: string;
    versions: number;
    version: null | {
      number: number;
      instructions: string | null;
      created_by: string | null;
      model: { model_id: string; provider_name: string } | null;
    };
  };
  models: { provider_model_id: string; model_id: string; provider_name: string }[];
  limits: { max_instructions: number };
}

describe.runIf(runtime)('the reviewer and settings API (WP 1-43)', () => {
  let s: Setup;
  let ids: Awaited<ReturnType<typeof seed>>;
  beforeAll(async () => {
    container = await startPostgres();
    s = await setupAt(await migratedDatabase('wp143_http'));
    ids = await seed(s);
  }, 180_000);
  afterAll(async () => {
    if (s) await teardown(s);
    await container?.stop();
  });

  const audits = (action: string) =>
    rows<{ after: Record<string, unknown> }>(
      s.url,
      `select after from audit_events where action = '${action}' order by at, id`,
    );

  it('refuses a request with no session and one from a signed-in user who is not the owner, and audits the refused change', async () => {
    for (const path of ['/api/v1/reviewer', '/api/v1/settings']) {
      expect((await s.booted.main(path)).status).toBe(401);
      expect((await s.stranger.get(path)).status).toBe(403);
    }
    const put = await s.stranger.put('/api/v1/reviewer', { provider_model_id: ids.good });
    expect(put.status).toBe(403);
    const putSettings = await s.stranger.put('/api/v1/settings', { artefact_days: 7 });
    expect(putSettings.status).toBe(403);
    const refused = await audits('provider.refused');
    expect(refused.map((r) => r.after['action'])).toEqual(
      expect.arrayContaining(['reviewer.update', 'settings.update']),
    );
    expect((await s.owner.get('/api/v1/reviewer')).json()).toMatchObject({ reviewer: null });
  });

  it('needs the exact Origin and the CSRF token on a change', async () => {
    expect(
      (await s.owner.put('/api/v1/reviewer', { provider_model_id: ids.good }, { csrf: 'none' }))
        .status,
    ).toBe(403);
    expect(
      (
        await s.owner.put(
          '/api/v1/settings',
          { artefact_days: 7 },
          { origin: 'https://evil.example' },
        )
      ).status,
    ).toBe(403);
    expect(((await s.owner.get('/api/v1/reviewer')).json() as ReviewerBody).reviewer).toBeNull();
    expect(
      ((await s.owner.get('/api/v1/settings')).json() as { artefact_days: number }).artefact_days,
    ).toBe(30);
  });

  it('offers only the models a person may choose: available, from a provider that is not disabled', async () => {
    const body = (await s.owner.get('/api/v1/reviewer')).json() as ReviewerBody;
    expect(body.models.map((m) => [m.provider_name, m.model_id]).sort()).toEqual([
      ['Ollama', 'llama3.1:8b'],
      ['Ollama', 'qwen3:32b'],
    ]);
    expect(body.limits.max_instructions).toBe(4000);
  });

  it('refuses what is not a model of a catalog, in words, and stores nothing', async () => {
    const put = (body: Record<string, unknown>) => s.owner.put('/api/v1/reviewer', body);
    const code = async (r: Awaited<ReturnType<typeof put>>) => (r.json() as { code: string }).code;
    expect(await code(await put({}))).toBe('invalid_request');
    expect(await code(await put({ provider_model_id: 'free text model' }))).toBe('invalid_request');
    const unknown = await put({ provider_model_id: '00000000-0000-7000-8000-000000000000' });
    expect([unknown.status, await code(unknown)]).toEqual([404, 'model_not_found']);
    const removed = await put({ provider_model_id: ids.removed });
    expect([removed.status, await code(removed)]).toEqual([409, 'model_deprecated']);
    const disabled = await put({ provider_model_id: ids.ofDisabled });
    expect([disabled.status, await code(disabled)]).toEqual([409, 'provider_disabled']);
    const long = await put({ provider_model_id: ids.good, instructions: 'x'.repeat(4001) });
    expect([long.status, await code(long)]).toEqual([422, 'instructions_too_long']);
    const control = await put({ provider_model_id: ids.good, instructions: 'a\u0000b' });
    expect([control.status, await code(control)]).toEqual([422, 'instructions_invalid']);
    expect(((await s.owner.get('/api/v1/reviewer')).json() as ReviewerBody).reviewer).toBeNull();
    expect(await audits('reviewer.version_created')).toEqual([]);
  });

  it('EXIT: sets the reviewer’s model and instructions as a version, keeps the old one on a change, and ignores a repeat', async () => {
    const first = await s.owner.put('/api/v1/reviewer', {
      provider_model_id: ids.good,
      instructions: 'Prefer small functions.',
    });
    expect(first.status).toBe(201);
    expect(first.json()).toMatchObject({
      changed: true,
      reviewer: {
        name: 'Correctness',
        versions: 1,
        version: {
          number: 1,
          instructions: 'Prefer small functions.',
          model: { model_id: 'llama3.1:8b', provider_name: 'Ollama' },
        },
      },
    });
    const repeat = await s.owner.put('/api/v1/reviewer', {
      provider_model_id: ids.good,
      instructions: 'Prefer small functions.',
    });
    expect(repeat.status).toBe(200);
    expect((repeat.json() as { changed: boolean }).changed).toBe(false);
    const second = await s.owner.put('/api/v1/reviewer', {
      provider_model_id: ids.better,
      instructions: '',
    });
    expect(second.json()).toMatchObject({
      changed: true,
      reviewer: {
        versions: 2,
        version: { number: 2, instructions: null, model: { model_id: 'qwen3:32b' } },
      },
    });
    const got = (await s.owner.get('/api/v1/reviewer')).json() as ReviewerBody;
    expect(got.reviewer?.version).toMatchObject({ number: 2, created_by: expect.any(String) });
    expect((await audits('reviewer.version_created')).map((a) => a.after['version'])).toEqual([
      1, 2,
    ]);
    // A model the reviewer used before is still in the catalog, and a version is never edited.
    expect(
      await rows<{ n: number }>(s.url, 'select count(*)::int as n from reviewer_versions'),
    ).toEqual([{ n: 2 }]);
  });

  it('settings: 30 days until changed, validated, versioned, and audited', async () => {
    const put = (body: Record<string, unknown>) => s.owner.put('/api/v1/settings', body);
    for (const bad of [
      {},
      { artefact_days: 0 },
      { artefact_days: 366 },
      { artefact_days: 1.5 },
      { artefact_days: 'soon' },
      { artefact_days: -3 },
    ]) {
      const res = await put(bad);
      expect([400, 422], JSON.stringify(bad)).toContain(res.status);
    }
    expect(
      (await s.owner.get('/api/v1/settings')).json() as {
        artefact_days: number;
        version: number | null;
      },
    ).toMatchObject({ artefact_days: 30, version: null });
    const saved = await put({ artefact_days: 7 });
    expect(saved.status).toBe(201);
    expect(saved.json()).toMatchObject({
      changed: true,
      settings: {
        artefact_days: 7,
        version: 1,
        limits: { min_artefact_days: 1, max_artefact_days: 365 },
      },
    });
    expect((await put({ artefact_days: 7 })).status).toBe(200);
    // A form post sends a number as text.
    expect((await put({ artefact_days: '14' })).json()).toMatchObject({
      settings: { artefact_days: 14, version: 2 },
    });
    expect((await audits('settings.update')).map((a) => a.after['artefact_days'])).toEqual([7, 14]);
  });

  it('"Try on a PR": the owner only, with the CSRF token, a checked repository and number, and words for what is missing', async () => {
    const post = (body: Record<string, unknown>, options?: Parameters<typeof s.owner.post>[2]) =>
      s.owner.post('/api/v1/reviewer/try', body, options);
    const code = (r: { json(): unknown }) => (r.json() as { code: string }).code;
    expect(
      (await s.booted.main('/api/v1/reviewer/try', { method: 'POST', headers: { origin: ORIGIN } }))
        .status,
    ).toBe(401);
    const stranger = await s.stranger.post('/api/v1/reviewer/try', { repo: 'acme/orders', pr: 7 });
    expect(stranger.status).toBe(403);
    expect((await post({ repo: 'acme/orders', pr: 7 }, { csrf: 'none' })).status).toBe(403);
    expect(
      (await post({ repo: 'acme/orders', pr: 7 }, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    for (const bad of [
      {},
      { repo: 'acme/orders' },
      { repo: 'not a repo', pr: 7 },
      { repo: "a/b'--", pr: 7 },
      { repo: 'acme/orders', pr: 0 },
      { repo: 'acme/orders', pr: 'seven' },
      { repo: 'acme/orders', pr: 1.5 },
    ]) {
      const res = await post(bad);
      expect([res.status, code(res)], JSON.stringify(bad)).toEqual([400, 'invalid_request']);
    }
    // Valid, but no repository of that name is installed: said so, before any request to GitHub.
    const unknown = await post({ repo: 'acme/orders', pr: 7 });
    expect([unknown.status, code(unknown)]).toEqual([404, 'repository_not_found']);
    expect(await rows(s.url, 'select id from session_turns')).toEqual([]);
    expect((await audits('provider.refused')).map((r) => r.after['action'])).toContain(
      'reviewer.try',
    );
  });

  it('reading a dry run: a bad id and an unknown id are the same "no such dry run"', async () => {
    for (const id of ['nope', '00000000-0000-7000-8000-000000000000']) {
      const res = await s.owner.get(`/api/v1/reviewer/try/${id}`);
      expect([res.status, (res.json() as { code: string }).code], id).toEqual([
        404,
        'try_not_found',
      ]);
    }
    expect(
      (await s.booted.main('/api/v1/reviewer/try/00000000-0000-7000-8000-000000000000')).status,
    ).toBe(401);
    expect(
      (await s.stranger.get('/api/v1/reviewer/try/00000000-0000-7000-8000-000000000000')).status,
    ).toBe(403);
  });
});
