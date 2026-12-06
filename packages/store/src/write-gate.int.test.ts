// WP 1-25: the durable write gate against a real PostgreSQL 17 (migration 0014; ADR-0024 section 7).
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.ts';
import { instanceOrgId } from './origin.ts';
import { createStore, type Store } from './store.ts';
import { readWriteGate, WriteGateError, writeGateFor } from './write-gate.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;

async function fresh(): Promise<{
  store: Store;
  orgId: string;
  installationId: string;
  other: string;
}> {
  const name = `wp125_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 12 });
  const orgId = await instanceOrgId(store);
  const make = async (external: string) =>
    (
      await store
        .forOrg(orgId)
        .insertInto('installations', {
          forge: 'github',
          base_url: 'https://github.com',
          external_id: external,
          account_login: `acct${external}`,
          account_type: 'organization',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  return { store, orgId, installationId: await make('11'), other: await make('12') };
}

describe.runIf(runtime)('the write gate (WP 1-25)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('gives the first write now and each next one a second later', async () => {
    const { store, orgId, installationId } = await fresh();
    try {
      const gate = writeGateFor(store, orgId, installationId);
      const waits = [await gate.reserve(), await gate.reserve(), await gate.reserve()];
      expect(waits[0]).toBe(0);
      expect(waits[1]).toBeGreaterThan(900);
      expect(waits[1]).toBeLessThanOrEqual(1000);
      expect(waits[2]).toBeGreaterThan(1900);
      expect(waits[2]).toBeLessThanOrEqual(2000);
    } finally {
      await store.destroy();
    }
  });

  it('gives forty simultaneous writers forty different seconds, with no two inside one second', async () => {
    const { store, orgId, installationId } = await fresh();
    try {
      const gate = writeGateFor(store, orgId, installationId);
      const started = Date.now();
      const waits = await Promise.all(Array.from({ length: 40 }, () => gate.reserve()));
      // Each wait is measured when its statement returns, so two waits differ from the slots' one second
      // by at most the time the whole burst took. That bound is exact, not a guess about load.
      const elapsed = Date.now() - started + 5;
      const sorted = [...waits].sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i += 1) {
        expect((sorted[i] as number) - (sorted[i - 1] as number)).toBeGreaterThanOrEqual(
          1000 - elapsed,
        );
        expect((sorted[i] as number) - (sorted[i - 1] as number)).toBeLessThanOrEqual(
          1000 + elapsed,
        );
      }
      expect(sorted[0]).toBeLessThanOrEqual(elapsed);
      expect(sorted.at(-1)).toBeGreaterThanOrEqual(39_000 - elapsed);
      // The gate's next free time is forty seconds out: one slot each, none shared.
      const gateRow = await readWriteGate(store, installationId);
      expect((gateRow?.nextWriteAt.getTime() ?? 0) - started).toBeGreaterThanOrEqual(40_000 - 5);
    } finally {
      await store.destroy();
    }
  });

  it('keeps the installations apart', async () => {
    const { store, orgId, installationId, other } = await fresh();
    try {
      const a = writeGateFor(store, orgId, installationId);
      const b = writeGateFor(store, orgId, other);
      await a.reserve();
      await a.reserve();
      expect(await b.reserve()).toBe(0);
    } finally {
      await store.destroy();
    }
  });

  it('holds writes off after a limit, for what GitHub said, and for longer on a repeat', async () => {
    const { store, orgId, installationId } = await fresh();
    try {
      const gate = writeGateFor(store, orgId, installationId);
      expect(await gate.limited(30)).toBe(30);
      const wait = await gate.reserve();
      expect(wait).toBeGreaterThan(29_000);
      expect(wait).toBeLessThanOrEqual(30_000);
      // The slot after that one follows it by a second, not by the hold-off again.
      expect(await gate.reserve()).toBeGreaterThan(30_000);

      expect(await gate.limited(null)).toBe(120);
      expect(await gate.limited(null)).toBe(240);
      expect((await readWriteGate(store, installationId))?.consecutiveLimits).toBe(3);
      await gate.succeeded();
      expect((await readWriteGate(store, installationId))?.consecutiveLimits).toBe(0);
      // A success does not lift a hold-off already set.
      expect((await readWriteGate(store, installationId))?.blockedUntil?.getTime()).toBeGreaterThan(
        Date.now() + 200_000,
      );
    } finally {
      await store.destroy();
    }
  });

  it('creates the gate on a limit that comes first, and is safe when two limits arrive together', async () => {
    const { store, orgId, installationId } = await fresh();
    try {
      const gate = writeGateFor(store, orgId, installationId);
      const seconds = await Promise.all([gate.limited(5), gate.limited(5), gate.limited(5)]);
      expect(seconds.sort((a, b) => a - b)).toEqual([5, 10, 20]);
      expect((await readWriteGate(store, installationId))?.consecutiveLimits).toBe(3);
    } finally {
      await store.destroy();
    }
  });

  it('refuses an installation from another org, and does not move its gate', async () => {
    const { store, installationId } = await fresh();
    try {
      const gate = writeGateFor(store, '00000000-0000-7000-8000-000000000000', installationId);
      await expect(gate.reserve()).rejects.toThrow();
      await expect(gate.limited(1)).rejects.toThrow();
      expect(await readWriteGate(store, installationId)).toBeNull();
      expect(WriteGateError.name).toBe('WriteGateError');
    } finally {
      await store.destroy();
    }
  });
});
