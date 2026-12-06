// WP 1-24: the instance's forge adapter against PostgreSQL 17 and the fake GitHub API: the App's JWT is
// signed from the sealed key (its issuer is the App id), every call goes through the egress module, and
// before the App exists there is no adapter.
import { randomBytes } from 'node:crypto';
import { MasterKey } from '@jury-forge/crypto';
import { createEgress } from '@jury-forge/gateway';
import { createStore, migrate } from '@jury-forge/store';
import { requireContainerRuntime, startFakeGithubApi, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createForge } from './forge.ts';
import { APP, boot, claim } from './github.fixture.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;

async function database(name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  await migrate({ databaseUrl: url.toString() });
  return url.toString();
}

describe.runIf(runtime)('the instance’s forge adapter (WP 1-24)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('has no adapter before the GitHub App exists', async () => {
    const url = await database('wp124_none');
    const store = createStore({ databaseUrl: url, maxConnections: 2 });
    try {
      const masterKey = MasterKey.fromBase64(randomBytes(32).toString('base64'));
      expect(await createForge({ store, masterKey })).toBeNull();
    } finally {
      await store.destroy();
    }
  });

  it('signs the App’s JWT from the sealed key, and reaches GitHub only through the egress rule', async () => {
    const url = await database('wp124_app');
    const booted = await boot(url);
    await claim(booted);
    const api = await startFakeGithubApi('acme', 'orders');
    const store = createStore({ databaseUrl: url, maxConnections: 2 });
    try {
      api.addPull({ number: 7 });
      const egress = createEgress({
        rules: [{ kind: 'local', origin: api.url, addresses: ['127.0.0.1'] }],
      });
      const forge = await createForge({
        store,
        masterKey: booted.masterKey,
        egress,
        apiBase: api.url,
      });
      expect(forge).not.toBeNull();
      const pull = await forge?.getPullRequest({
        repo: { installationId: 11, owner: 'acme', name: 'orders' },
        number: 7,
      });
      expect(pull).toMatchObject({ number: 7, headSha: 'a'.repeat(40) });

      const mint = api.requests.find((r) => r.path.includes('access_tokens'));
      const jwt = (mint?.authorization ?? '').replace('Bearer ', '').split('.');
      expect(jwt).toHaveLength(3);
      const claims = JSON.parse(Buffer.from(jwt[1] as string, 'base64url').toString('utf8')) as {
        iss: string | number;
      };
      expect(String(claims.iss)).toBe(String(APP.id));
      // The pull request was read with an installation token, not the JWT.
      expect(api.requests.find((r) => r.path.startsWith('/repos/'))?.authorization).toMatch(
        /^token ghs_fake/,
      );

      // An address the rule does not allow is refused before a socket opens.
      const stranger = await createForge({
        store,
        masterKey: booted.masterKey,
        egress,
        apiBase: 'http://127.0.0.2:9',
      });
      await expect(
        stranger?.getPullRequest({
          repo: { installationId: 11, owner: 'acme', name: 'orders' },
          number: 7,
        }),
      ).rejects.toMatchObject({ code: 'forbidden' });
    } finally {
      await store.destroy();
      await api.stop();
      await booted.app.stop();
    }
  }, 120_000);
});
