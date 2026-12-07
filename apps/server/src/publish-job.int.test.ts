// WP 1-25 exit: the publish queue against PostgreSQL 17, the real queue, and the fake GitHub API.
// A worker that posts a review and dies before recording it must not post a second one on the retry;
// the jobs of one installation run one at a time, a second apart; a limit puts a job back for the time
// the host said, and ends when the write goes through.
import { createGithubForge, createInstallationTokens, publishReviewOnce } from '@jury-forge/forge';
import {
  createStore,
  GraphileJobQueue,
  instanceOrgId,
  migrate,
  readWriteGate,
  type Store,
} from '@jury-forge/store';
import {
  type FakeGithubApi,
  requireContainerRuntime,
  startFakeGithubApi,
  startPostgres,
} from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PUBLISH_TASK,
  type PublishContext,
  publishJobHandler,
  publishJobSpec,
} from './publish-job.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const SHA = 'a'.repeat(40);

interface World {
  store: Store;
  queue: GraphileJobQueue;
  api: FakeGithubApi;
  orgId: string;
  installations: { id: string; external: number }[];
  runs: { attempt: number; installation: string; start: number; end: number }[];
  /** Every job the handler put back. */
  requeued: { requeues: number | undefined; runAt: Date | undefined }[];
  stop: () => Promise<void>;
}

async function world(
  run: (context: PublishContext, world: World) => Promise<void>,
): Promise<World> {
  const name = `wp125job_${++databases}`;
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
  const installations: World['installations'] = [];
  for (const external of [11, 12]) {
    const row = await store
      .forOrg(orgId)
      .insertInto('installations', {
        forge: 'github',
        base_url: 'https://github.com',
        external_id: String(external),
        account_login: `acct${external}`,
        account_type: 'organization',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    installations.push({ id: row.id, external });
  }
  const api = await startFakeGithubApi('acme', 'orders');
  api.addPull({ number: 7, headSha: SHA });
  const tokens = createInstallationTokens({ jwt: async () => 'jwt', fetch, apiBase: api.url });
  const inner = createGithubForge({ fetch, tokens, apiBase: api.url });
  const queue = new GraphileJobQueue(store, {
    databaseUrl: url.toString(),
    pollIntervalMs: 100,
    concurrency: 4,
  });
  const requeued: World['requeued'] = [];
  const w: World = {
    store,
    queue,
    api,
    orgId,
    installations,
    runs: [],
    requeued,
    stop: async () => {},
  };
  queue.onJob(
    PUBLISH_TASK,
    publishJobHandler({
      store,
      queue: {
        enqueue: (spec) => {
          requeued.push({
            requeues: (spec.payload as { requeues?: number }).requeues,
            runAt: spec.runAt,
          });
          return queue.enqueue(spec);
        },
      },
      forgeFor: async () => inner,
      run: async (context) => {
        const start = Date.now();
        try {
          await run(context, w);
        } finally {
          w.runs.push({
            attempt: context.job.attempt,
            installation: context.payload.installation_id,
            start,
            end: Date.now(),
          });
        }
      },
    }),
  );
  await queue.start();
  w.stop = async () => {
    await queue.stop();
    await api.stop();
    await store.destroy();
  };
  return w;
}

async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const repoOf = (external: number) => ({ installationId: external, owner: 'acme', name: 'orders' });

describe.runIf(runtime)('the publish queue (WP 1-25)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('does not post a second review when the worker died after posting the first', async () => {
    const outcomes: boolean[] = [];
    const w = await world(async ({ forge, job, payload }) => {
      const external = w.installations.find((i) => i.id === payload.installation_id)?.external ?? 0;
      const posted = await publishReviewOnce(
        forge,
        { repo: repoOf(external), number: 7 },
        {
          headSha: SHA,
          body: 'Two things.',
          comments: [{ path: 'src/orders.ts', line: 1, body: 'Look.' }],
          externalId: `turn-${payload.turn_id}`,
        },
      );
      outcomes.push(posted.alreadyPublished);
      // The worker dies here on the first attempt, before the review is recorded anywhere.
      if (job.attempt === 1) throw new Error('worker lost');
    });
    try {
      await w.queue.enqueue(
        publishJobSpec({
          org_id: w.orgId,
          installation_id: w.installations[0]?.id as string,
          turn_id: 't1',
        }),
      );
      await until(() => w.runs.length >= 2, 30_000);
      expect(outcomes).toEqual([false, true]);
      expect(w.runs.map((r) => r.attempt)).toEqual([1, 2]);
      expect(w.api.reviews).toHaveLength(1);
      expect(w.api.comments).toHaveLength(1);
    } finally {
      await w.stop();
    }
  }, 60_000);

  it('runs one installation’s jobs one at a time, a second apart, while another installation is not held up', async () => {
    const w = await world(async ({ forge, payload }) => {
      const external = w.installations.find((i) => i.id === payload.installation_id)?.external ?? 0;
      await forge.createIssueComment(
        { repo: repoOf(external), number: 7 },
        `from ${payload.turn_id}`,
      );
    });
    try {
      const [a, b] = w.installations;
      for (const turn of ['a1', 'a2', 'a3', 'a4']) {
        await w.queue.enqueue(
          publishJobSpec({ org_id: w.orgId, installation_id: a?.id as string, turn_id: turn }),
        );
      }
      await w.queue.enqueue(
        publishJobSpec({ org_id: w.orgId, installation_id: b?.id as string, turn_id: 'b1' }),
      );
      await until(() => w.api.comments.length >= 5, 30_000);
      // A job records its run just after its write returns, so wait for all five before reading them.
      await until(() => w.runs.length >= 5, 5_000);

      const mine = w.runs.filter((r) => r.installation === a?.id).sort((x, y) => x.start - y.start);
      for (let i = 1; i < mine.length; i += 1) {
        expect((mine[i] as { start: number }).start).toBeGreaterThanOrEqual(
          (mine[i - 1] as { end: number }).end,
        );
      }
      const posts = w.api.requests
        .filter((r) => r.method === 'POST' && r.path.endsWith('/issues/7/comments'))
        .map((r) => r.at);
      // Five comments: four for installation a, one for b. A's four are a second apart or more.
      expect(posts).toHaveLength(5);
      const other = w.runs.find((r) => r.installation === b?.id) as { end: number };
      // The guarantee is on the writes the host receives, not on when a job's own code finished (that adds the job's
      // latency, which a loaded runner stretches and shrinks): installation a's four comments are a second apart.
      const aPosts = w.api.requests
        .filter(
          (r) =>
            r.method === 'POST' &&
            r.path.endsWith('/issues/7/comments') &&
            String(r.body['body']).startsWith('from a'),
        )
        .map((r) => r.at)
        .sort((x, y) => x - y);
      expect(aPosts).toHaveLength(4);
      for (let i = 1; i < aPosts.length; i += 1) {
        expect((aPosts[i] as number) - (aPosts[i - 1] as number)).toBeGreaterThanOrEqual(900);
      }
      const aEnds = mine.map((r) => r.end);
      // The other installation did not wait behind that chain.
      expect(other.end).toBeLessThan(aEnds.at(-1) as number);
    } finally {
      await w.stop();
    }
  }, 60_000);

  it('puts a job back for what the host said when it limits the installation, and carries on after', async () => {
    const w = await world(async ({ forge, payload }) => {
      await forge.createIssueComment({ repo: repoOf(11), number: 7 }, `from ${payload.turn_id}`);
    });
    try {
      w.api.fail({
        match: 'POST /repos/acme/orders/issues/7/comments',
        status: 403,
        headers: { 'retry-after': '2' },
        body: { message: 'You have exceeded a secondary rate limit.' },
        times: 1,
      });
      const id = w.installations[0]?.id as string;
      await w.queue.enqueue(
        publishJobSpec({ org_id: w.orgId, installation_id: id, turn_id: 'limited' }),
      );
      await until(() => w.api.comments.length >= 1, 30_000);
      await until(() => w.runs.length >= 2, 5_000);

      const posts = w.api.requests.filter(
        (r) => r.method === 'POST' && r.path.endsWith('/issues/7/comments'),
      );
      expect(posts).toHaveLength(2);
      expect(
        (posts[1] as { at: number }).at - (posts[0] as { at: number }).at,
      ).toBeGreaterThanOrEqual(1_900);
      expect(w.runs.map((r) => r.attempt)).toEqual([1, 1]);
      expect(w.requeued).toHaveLength(1);
      expect(w.requeued[0]?.requeues).toBe(1);
      // The run of limits ended with the success.
      await until(async () => (await readWriteGate(w.store, id))?.consecutiveLimits === 0, 5_000);
    } finally {
      await w.stop();
    }
  }, 60_000);

  it('gives up on an installation that stays limited, instead of looping', async () => {
    const w = await world(async ({ forge }) => {
      await forge.createIssueComment({ repo: repoOf(11), number: 7 }, 'x');
    });
    try {
      const { MAX_PUBLISH_REQUEUES } = await import('./publish-job.ts');
      const id = w.installations[0]?.id as string;
      w.api.fail({
        match: 'POST /repos/acme/orders/issues/7/comments',
        status: 403,
        headers: { 'retry-after': '1' },
      });
      await w.queue.enqueue(
        publishJobSpec({
          org_id: w.orgId,
          installation_id: id,
          turn_id: 'stuck',
          requeues: MAX_PUBLISH_REQUEUES,
        }),
      );
      await until(() => w.runs.length >= 1, 30_000);
      await new Promise((r) => setTimeout(r, 1_500));
      // At the cap the limit goes to the queue's own retry, not back in as a new job.
      expect(w.requeued).toEqual([]);
      expect(w.api.comments).toHaveLength(0);
    } finally {
      await w.stop();
    }
  }, 60_000);
});
