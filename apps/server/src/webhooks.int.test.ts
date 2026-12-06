// WP 1-23 through the real `app` and `worker` roles against PostgreSQL 17: a signed delivery is kept,
// deduplicated, and queued inside the request (202, no other work); the worker maps it to an intent and
// keeps installations and repositories current. Payloads are shaped as GitHub documents them (testkit).

import { Writable } from 'node:stream';
import { createStore, migrate, type Store } from '@jury-forge/store';
import { githubPayloads as p, requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleEnv } from './env.ts';
import { type Booted, boot, claim, form, ORIGIN, signed } from './github.fixture.ts';
import { createLogger } from './logger.ts';
import { type RunningWorker, startWorker } from './worker.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let booted: Booted;
let store: Store;
let worker: RunningWorker | null = null;
let url: string;
let counter = 0;

async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text, params)).rows as T[];
  } finally {
    await client.end();
  }
}

/** A signed delivery as GitHub sends it. */
function deliver(
  event: string,
  payload: unknown,
  over: { id?: string; signature?: string | null; raw?: string } = {},
) {
  const body = over.raw ?? JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': event,
    'x-github-delivery': over.id ?? `d-${++counter}-${Math.random().toString(16).slice(2, 8)}`,
  };
  if (over.signature !== null) headers['x-hub-signature-256'] = over.signature ?? signed(body);
  return booted.main('/api/webhooks/github', { method: 'POST', headers, body });
}

async function delivery(id: string) {
  return (
    await rows<{
      status: string;
      intent: string | null;
      event: string;
      payload_artefact_id: string | null;
    }>(
      'select status, intent, event, payload_artefact_id from webhook_deliveries where delivery_id = $1',
      [id],
    )
  )[0];
}
async function settled(id: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await delivery(id);
    if (row !== undefined && row.status !== 'received') return row;
    if (Date.now() > deadline) throw new Error(`delivery ${id} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.runIf(runtime)('webhook ingest (WP 1-23)', () => {
  beforeAll(async () => {
    container = await startPostgres();
    const admin = new pg.Client({ connectionString: container.getConnectionUri() });
    await admin.connect();
    await admin.query('create database wp123_api');
    await admin.end();
    const u = new URL(container.getConnectionUri());
    u.pathname = '/wp123_api';
    url = u.toString();
    await migrate({ databaseUrl: url });
    booted = await boot(url);
    const { cookie, csrf } = await claim(booted);
    const selected = await booted.main('/api/setup/installation', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie },
      body: form({ csrf, installation_id: '11' }),
    });
    expect(selected.status).toBe(200);
    store = createStore({ databaseUrl: url, maxConnections: 4 });
  }, 180_000);

  afterAll(async () => {
    await worker?.stop();
    await store?.destroy();
    await booted?.app.stop();
    await container?.stop();
  });

  const jobs = () =>
    rows<{ n: string }>(
      "select count(*) as n from graphile_worker.jobs where task_identifier = 'webhook.ingest'",
    ).then((r) => Number(r[0]?.n));

  describe('the request', () => {
    it('keeps a signed delivery and queues its job, and answers 202', async () => {
      const before = await jobs();
      const reply = await deliver(
        'pull_request',
        p.pullRequestEvent('labeled', { label: 'jury:pr-review' }),
        { id: 'keep-1' },
      );
      expect(reply.status).toBe(202);
      expect(reply.json()).toMatchObject({ accepted: true, duplicate: false, ignored: null });
      expect(await delivery('keep-1')).toMatchObject({ status: 'received', event: 'pull_request' });
      expect((await delivery('keep-1'))?.payload_artefact_id).not.toBeNull();
      expect(await jobs()).toBe(before + 1);
    });

    it('answers a repeated delivery with 202 and starts no second job', async () => {
      await deliver('pull_request', p.pullRequestEvent('opened'), { id: 'dup-1' });
      const before = await jobs();
      const again = await deliver('pull_request', p.pullRequestEvent('opened'), { id: 'dup-1' });
      expect(again.status).toBe(202);
      expect(again.json()).toMatchObject({ duplicate: true });
      expect(await jobs()).toBe(before);
      expect(
        await rows("select id from webhook_deliveries where delivery_id = 'dup-1'"),
      ).toHaveLength(1);
    });

    it('refuses what is not signed, signed wrongly, or not JSON, and keeps nothing', async () => {
      const body = JSON.stringify(p.ping());
      const unsigned = await deliver('ping', null, { id: 'bad-1', raw: body, signature: null });
      expect(unsigned.status).toBe(401);
      const wrong = await deliver('ping', null, {
        id: 'bad-2',
        raw: body,
        signature: signed(`${body} `),
      });
      expect(wrong.status).toBe(401);
      const notJson = await deliver('ping', null, { id: 'bad-3', raw: 'not json' });
      expect(notJson.status).toBe(400);
      expect(
        await rows(
          "select id from webhook_deliveries where delivery_id in ('bad-1','bad-2','bad-3')",
        ),
      ).toEqual([]);
    });

    it('refuses a delivery with no id or event, even when it is signed', async () => {
      const body = JSON.stringify(p.ping());
      const noId = await booted.main('/api/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-hub-signature-256': signed(body),
        },
        body,
      });
      expect(noId.status).toBe(400);
    });

    it('records a replay of an old event as ignored, and queues nothing', async () => {
      const old = p.issueComment();
      (old.comment as { updated_at: string }).updated_at = new Date(
        Date.now() - 10 * 86_400_000,
      ).toISOString();
      const before = await jobs();
      const reply = await deliver('issue_comment', old, { id: 'stale-1' });
      expect(reply.status).toBe(202);
      expect(reply.json()).toMatchObject({ ignored: 'stale' });
      expect(await delivery('stale-1')).toMatchObject({
        status: 'ignored',
        intent: 'ignored:stale',
        payload_artefact_id: null,
      });
      expect(await jobs()).toBe(before);
    });

    it('records an oversized payload as ignored and keeps no copy', async () => {
      const huge = JSON.stringify({
        ...p.pullRequestEvent('opened'),
        padding: 'x'.repeat(2_200_000),
      });
      const reply = await deliver('pull_request', null, { id: 'big-1', raw: huge });
      expect(reply.status).toBe(202);
      expect(reply.json()).toMatchObject({ ignored: 'payload_too_large' });
      expect(await delivery('big-1')).toMatchObject({
        status: 'ignored',
        intent: 'ignored:payload_too_large',
        payload_artefact_id: null,
      });
    });

    it('stays well inside 300 ms at p99, one at a time and twenty at once', async () => {
      const time = async () => {
        const start = performance.now();
        const reply = await deliver('pull_request', p.pullRequestEvent('synchronize'));
        expect(reply.status).toBe(202);
        return performance.now() - start;
      };
      const serial: number[] = [];
      for (let i = 0; i < 100; i += 1) serial.push(await time());
      const parallel = await Promise.all(Array.from({ length: 20 }, time));
      const p99 = (values: number[]) =>
        [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.99) - 1] as number;
      expect(p99(serial)).toBeLessThan(300);
      expect(p99(parallel)).toBeLessThan(300);
    }, 60_000);

    it('does the request’s work and nothing more: no GitHub call, no session, no turn', async () => {
      const github = booted.github.calls?.length ?? 0;
      await deliver('pull_request', p.pullRequestEvent('labeled', { label: 'jury:pr-review' }), {
        id: 'nowork-1',
      });
      expect(booted.github.calls?.length ?? 0).toBe(github);
      expect(await rows('select id from pr_sessions')).toEqual([]);
      expect(await rows('select id from session_turns')).toEqual([]);
    });
  });

  describe('the worker', () => {
    beforeAll(async () => {
      const lines: string[] = [];
      const sink = new Writable({
        write: (chunk, _e, done) => {
          lines.push(String(chunk));
          done();
        },
      });
      const env: RoleEnv = {
        databaseUrl: url,
        masterKey: booted.masterKey,
        logLevel: 'info',
        setupBind: { host: '127.0.0.1', port: 0, loopback: true },
        publicUrl: null,
        trustedProxies: null,
      };
      // No GitHub is reachable from a test: the safety core's permission lookup gets no adapter.
      worker = await startWorker({
        env,
        logger: createLogger('info', 'worker', sink),
        forgeFor: async () => null,
      });
    }, 60_000);

    it('hands a review request to the safety core, which refuses it when no adapter can vouch for the sender', async () => {
      const id = 'safety-1';
      const res = await deliver(
        'pull_request',
        p.pullRequestEvent('labeled', { label: 'jury:pr-review' }),
        { id },
      );
      expect(res.status).toBe(202);
      expect(await settled(id)).toMatchObject({ status: 'processed', intent: 'review_requested' });
      const audit = await rows<{ after: { reason: string; actor: string; intent: string } }>(
        "select after from audit_events where action = 'trigger.refused' and after->>'delivery' = $1",
        [id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]?.after).toMatchObject({
        reason: 'permission_unknown',
        actor: 'octocat',
        intent: 'review_requested',
      });
    });

    it('maps what was queued, and records the intent beside the event', async () => {
      expect(await settled('keep-1')).toMatchObject({
        status: 'processed',
        intent: 'review_requested',
      });
      expect(await settled('dup-1')).toMatchObject({ status: 'processed', intent: 'pr_opened' });
    });

    it('records an event it has no use for as ignored, with the reason', async () => {
      await deliver('star', { action: 'created' }, { id: 'star-1' });
      expect(await settled('star-1')).toMatchObject({
        status: 'ignored',
        intent: 'ignored:unsupported_event',
      });
      await deliver('pull_request', p.pullRequestEvent('labeled', { label: 'bug' }), {
        id: 'label-1',
      });
      expect(await settled('label-1')).toMatchObject({
        status: 'ignored',
        intent: 'ignored:other_label',
      });
    });

    it('keeps the repositories current from the events that carry them', async () => {
      const repo = await rows<{ full_name: string; private: boolean }>(
        'select full_name, private from repositories where external_id = 4242',
      );
      expect(repo).toEqual([{ full_name: 'acme/orders', private: true }]);
      await deliver('installation_repositories', p.installationRepositories('added'), {
        id: 'repos-1',
      });
      expect(await settled('repos-1')).toMatchObject({ intent: 'repositories_changed' });
      expect(
        (
          await rows<{ full_name: string }>('select full_name from repositories order by full_name')
        ).map((r) => r.full_name),
      ).toEqual(['acme/billing', 'acme/orders']);
    });

    it('follows the installation: suspended, active again, removed, each audited', async () => {
      const status = async () =>
        (
          await rows<{ status: string }>('select status from installations where external_id = 11')
        )[0]?.status;
      await deliver('installation', p.installationEvent('suspend'), { id: 'inst-1' });
      await settled('inst-1');
      expect(await status()).toBe('suspended');
      await deliver('installation', p.installationEvent('unsuspend'), { id: 'inst-2' });
      await settled('inst-2');
      expect(await status()).toBe('active');
      await deliver('installation', p.installationEvent('deleted'), { id: 'inst-3' });
      await settled('inst-3');
      expect(await status()).toBe('removed');
      const audit = await rows<{ action: string }>(
        "select action from audit_events where action in ('installation.suspended','installation.active','installation.removed') order by at",
      );
      expect(audit.map((a) => a.action)).toEqual([
        'installation.suspended',
        'installation.active',
        'installation.removed',
      ]);
    });

    it('answers a ping, and a reply, without starting anything', async () => {
      await deliver('ping', p.ping(), { id: 'ping-1' });
      expect(await settled('ping-1')).toMatchObject({ status: 'processed', intent: 'ping' });
      await deliver('issue_comment', p.issueComment(), { id: 'reply-1' });
      expect(await settled('reply-1')).toMatchObject({ status: 'processed', intent: 'reply' });
      expect(await rows('select id from session_turns')).toEqual([]);
    });
  });
});
