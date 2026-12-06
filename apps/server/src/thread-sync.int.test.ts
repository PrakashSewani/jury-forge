// WP 1-34 exit: a review request goes through the real admission, the real queue (the turn's job enqueued in the
// transaction that creates the turn), and the six real steps, to the fake GitHub: one comment review with inline
// comments, the Check Run completed, the findings and the coverage manifest recorded. A retry after a crash that
// follows the post posts no second review. PostgreSQL 17, the real adapter, the real runner; only the model is
// scripted (the gateway itself is proved in model-gateway.int.test.ts).
import type { ModelGateway } from '@jury-forge/contracts';
import { intentOf, type WebhookIntent } from '@jury-forge/domain';
import { createGithubForge, createInstallationTokens } from '@jury-forge/forge';
import {
  type ClaimedDelivery,
  createStore,
  GraphileJobQueue,
  instanceOrgId,
  migrate,
  type Store,
  setBinding,
  writeOriginSetting,
} from '@jury-forge/store';
import {
  type FakeGithubApi,
  githubPayloads as p,
  requireContainerRuntime,
  startFakeGithubApi,
  startPostgres,
} from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observeReply } from './observe-reply.ts';
import { handleReply } from './reply-trigger.ts';
import { startReview } from './review-start.ts';
import { syncAllSessions, syncSessionThreads } from './thread-sync-job.ts';
import { TURN_TASK, turnJobHandler, turnJobSpec } from './turn-job.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
let humanSeq = 0;
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };
const HEAD = '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c';
const BASE = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const BOT = 'jury-forge[bot]';
const SELF = { appId: 9001, slug: 'jury-forge' };

beforeAll(async () => {
  container = await startPostgres();
}, 120_000);
afterAll(async () => {
  await container?.stop();
});

const DIFF = [
  'diff --git a/src/orders.ts b/src/orders.ts',
  '--- a/src/orders.ts',
  '+++ b/src/orders.ts',
  '@@ -1 +1,5 @@',
  '-old',
  '+const first = load(id);',
  '+const value = compute(input);',
  '+const second = save(value);',
  '+const third = emit(second);',
  '+return third;',
  '',
].join('\n');
const REAL = {
  file: 'src/orders.ts',
  line: 2,
  severity: 'high',
  category: 'correctness',
  title: 'Input is not validated',
  body: 'compute() trusts input.',
  evidence: 'const value = compute(input);',
  confidence: 0.8,
};
const INVENTED = { ...REAL, title: 'Invented', evidence: 'const neverWritten = elsewhere(42);' };
const SECOND = {
  ...REAL,
  line: 4,
  title: 'Save can throw',
  evidence: 'const second = save(value);',
  severity: 'critical',
};

interface Script {
  answer: () => { summary: string; findings: unknown[] };
  /** What the agent says to a reply (the model call whose schema is `reply_output`). */
  reply?: () => { stance: string; reply: string };
  /** The prompt of each reply call, for what the model was shown. */
  seenReplies?: { system: string; user: string }[];
  onCall?: (n: number) => void | Promise<void>;
  fail?: (n: number) => Error | null;
}

async function world(over: { diff?: string; diffPaths?: string[]; script?: Partial<Script> } = {}) {
  const name = `wp137_${++databases}`;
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
  const store: Store = createStore({ databaseUrl: url.toString(), maxConnections: 10 });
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
      language: 'typescript',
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
      context_window: 200_000,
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
  await setBinding(store, {
    repositoryId: repository.id,
    reviewerId: reviewer.id,
    selection: 'required',
    enabled: true,
    actor: { type: 'system', id: null },
  });

  const api: FakeGithubApi = await startFakeGithubApi('acme', 'orders');
  api.roles.set('writer', 'write');
  api.addPull({
    number: 7,
    headSha: HEAD,
    baseSha: BASE,
    diff: over.diff ?? DIFF,
    diffPaths: over.diffPaths ?? ['src/orders.ts'],
  });
  api.files.set(`${BASE}:AGENTS.md`, { content: 'Prefer small functions.' });
  const tokens = createInstallationTokens({ jwt: async () => 'jwt', fetch, apiBase: api.url });
  const forge = createGithubForge({ fetch, tokens, apiBase: api.url });

  const script: Script = {
    answer: () => ({ summary: 'Two things.', findings: [REAL, SECOND, INVENTED] }),
    ...over.script,
  };
  let calls = 0;
  let replyCalls = 0;
  const gateway: ModelGateway = {
    async complete(input) {
      if (input.schemaName === 'reply_output') {
        replyCalls += 1;
        script.seenReplies?.push({ system: input.system, user: input.messages[0]?.content ?? '' });
        return {
          output: input.schema.parse(
            (
              script.reply ??
              (() => ({
                stance: 'maintain',
                reply: 'The finding still stands: the diff shows tenantId unchecked.',
              }))
            )(),
          ),
          mode: 'tool',
          endpoint: 'chat',
          modelId: 'm',
          finishReason: 'stop',
          usage: { input: 900, output: 80, reasoning: null, cacheRead: null },
          latencyMs: 5,
          repaired: false,
          redactions: { total: 0, byRule: {} },
          artefactIds: [],
        } as never;
      }
      calls += 1;
      await script.onCall?.(calls);
      const failure = script.fail?.(calls);
      if (failure) throw failure;
      return {
        output: input.schema.parse(script.answer()),
        mode: 'tool',
        endpoint: 'chat',
        modelId: 'm',
        finishReason: 'stop',
        usage: { input: 1500, output: 300, reasoning: null, cacheRead: null },
        latencyMs: 5,
        repaired: false,
        redactions: { total: 0, byRule: {} },
        artefactIds: [],
      } as never;
    },
  };
  const queue = new GraphileJobQueue(store, {
    databaseUrl: url.toString(),
    pollIntervalMs: 100,
    concurrency: 2,
  });
  let lose: ((step: string, attempt: number) => void) | undefined;
  queue.onJob(
    TURN_TASK,
    turnJobHandler({
      store,
      forgeFor: async () => forge,
      gateway,
      botLogin: async () => BOT,
      appSlug: async () => SELF.slug,
      sessionUrl: async (id) => `https://jury.example.com/sessions/${id}`,
      writeIntervalMs: 5,
      afterStep: (step, attempt) => lose?.(step, attempt),
    }),
  );
  await queue.start();

  const intent = intentOf(
    'pull_request',
    p.pullRequestEvent('labeled', {
      label: 'jury:pr-review',
      sender: { login: 'writer', id: 1, type: 'User' },
    }),
  ) as Extract<WebhookIntent, { kind: 'review_requested' }>;
  const request = (deliveryId = 'd-1') => {
    const delivery: ClaimedDelivery = {
      id: '00000000-0000-7000-8000-000000000001',
      deliveryId,
      event: 'x',
      action: null,
      installationId: null,
      receivedAt: new Date(),
      payload: null,
    };
    return startReview(
      {
        store,
        current: CURRENT,
        forgeFor: async () => forge,
        botLogin: async () => BOT,
        writeIntervalMs: 5,
        enqueue: async (tx, t) =>
          void (await queue.enqueueTx(tx, turnJobSpec(t.orgId, t.turnId, t.sessionId))),
      },
      orgId,
      { intent, delivery, untrusted: false },
    );
  };
  return {
    store,
    orgId,
    api,
    request,
    queue,
    calls: () => calls,
    forge,
    replyCalls: () => replyCalls,
    script,
    /** A person's comment arrives: kept as a version, then the safety core and the budgets decide. */
    human: async (event: string, payload: unknown, deliveryId = `h-${++humanSeq}`) => {
      const intent = intentOf(event, payload) as Extract<WebhookIntent, { kind: 'reply' }>;
      const delivery: ClaimedDelivery = {
        id: '00000000-0000-7000-8000-0000000000aa',
        deliveryId,
        event,
        action: null,
        installationId: null,
        receivedAt: new Date(),
        payload: null,
      };
      const observed = await observeReply({ store, selfIdentity: async () => SELF }, orgId, intent);
      if (observed === null) return { observed: null, outcome: null };
      const outcome = await handleReply(
        {
          store,
          forgeFor: async () => forge,
          selfIdentity: async () => SELF,
          queue,
          debounceMs: 80,
        },
        orgId,
        intent,
        delivery,
        observed,
      );
      return { observed, outcome };
    },
    repositoryId: repository.id,
    losing: (f: (step: string, attempt: number) => void) => {
      lose = f;
    },
    stop: async () => {
      await queue.stop();
      await api.stop();
      await store.destroy();
    },
  };
}

const turnOf = (w: Awaited<ReturnType<typeof world>>) =>
  w.store.forOrg(w.orgId).selectFrom('session_turns').selectAll().executeTakeFirstOrThrow();
async function finished(w: Awaited<ReturnType<typeof world>>, ms = 40_000) {
  const end = Date.now() + ms;
  for (;;) {
    const turn = await turnOf(w);
    if (['completed', 'failed', 'budget_stopped', 'superseded'].includes(turn.status)) {
      // The job tells the Check Run after the turn is finished: wait for that too.
      if (turn.status !== 'superseded') await settled(w);
      return turn;
    }
    if (Date.now() > end) throw new Error(`the turn did not finish: ${turn.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** The job tells the Check Run after it finishes the turn, so wait for the check, not just the turn. */
async function settled(w: Awaited<ReturnType<typeof world>>, ms = 20_000) {
  const end = Date.now() + ms;
  const progress = () => w.api.comments.find((c) => c.body.includes('jury-forge-progress'));
  // The Check Run is completed first and the progress comment edited right after: both are the end of a review.
  while (
    w.api.checkRuns[0]?.['status'] !== 'completed' ||
    progress()?.body.includes('Jury Forge is reviewing this PR') === true
  ) {
    if (Date.now() > end)
      throw new Error('the Check Run and the progress comment were never completed');
    await new Promise((r) => setTimeout(r, 50));
  }
}

type World = Awaited<ReturnType<typeof world>>;
let commentIds = 9000;

/** A review is requested and published; returns the host's id of the inline comment of the first finding. */
async function reviewed(w: World): Promise<{ rootId: number }> {
  await w.request();
  expect((await finished(w)).status).toBe('completed');
  const row = await w.store
    .forOrg(w.orgId)
    .selectFrom('session_findings')
    .select('external_id')
    .orderBy('line')
    .executeTakeFirstOrThrow();
  return { rootId: Number(row.external_id) };
}
const inThread = (rootId: number, body: string, over: Record<string, unknown> = {}) =>
  p.reviewComment({ inReplyTo: rootId, id: ++commentIds, body, ...over });
const markerComments = (w: World) =>
  w.api.comments.filter((c) => c.body.includes('jury-forge-reply:'));
const messages = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_messages')
    .select(['id', 'role', 'author_login', 'thread_id', 'github_comment_id'])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const replyTurns = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_turns')
    .selectAll()
    .where('trigger', '=', 'reply')
    .execute();
async function until(check: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}
const versionsOfAll = async (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('message_versions')
    .select(['session_message_id', 'body', 'answered_by_turn_id'])
    .orderBy('observed_at')
    .orderBy('id')
    .execute();

const findingRows = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_findings')
    .select(['id', 'fingerprint', 'status'])
    .orderBy('line')
    .execute();
const deps = (w: World) => ({
  store: w.store,
  forgeFor: async () => w.forge,
  botLogin: async () => BOT,
});
const sessionId = async (w: World) =>
  (await w.store.forOrg(w.orgId).selectFrom('pr_sessions').select('id').executeTakeFirstOrThrow())
    .id;
const audits = (w: World, action: string) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select(['id', 'before', 'after'])
    .where('action', '=', action)
    .execute();

describe.runIf(runtime)('a thread a person resolves reaches its finding (WP 1-37)', () => {
  it('EXIT: a native GitHub resolve updates the finding, and an unresolve reopens it', async () => {
    const w = await world();
    try {
      await reviewed(w);
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['open', 'open']);
      const sid = await sessionId(w);

      // Nothing resolved on the host: nothing changes.
      expect(await syncSessionThreads(deps(w), w.orgId, sid)).toMatchObject({
        resolved: 0,
        reopened: 0,
        unchanged: 2,
      });

      // A person clicks "Resolve conversation".
      for (const t of w.api.threads) t.resolved = true;
      expect(await syncSessionThreads(deps(w), w.orgId, sid)).toMatchObject({
        resolved: 2,
        reopened: 0,
      });
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['resolved', 'resolved']);
      expect(await audits(w, 'finding.resolved_on_host')).toHaveLength(2);

      // Syncing again is a no-op and audits nothing more.
      expect(await syncSessionThreads(deps(w), w.orgId, sid)).toMatchObject({
        resolved: 0,
        unchanged: 2,
      });
      expect(await audits(w, 'finding.resolved_on_host')).toHaveLength(2);

      // And back.
      for (const t of w.api.threads) t.resolved = false;
      expect(await syncSessionThreads(deps(w), w.orgId, sid)).toMatchObject({ reopened: 2 });
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['reopened', 'reopened']);
      expect((await audits(w, 'finding.reopened_on_host'))[0]?.before).toEqual({
        status: 'resolved',
      });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('never undoes a decision the thread does not own: a dismissed finding stays dismissed', async () => {
    const w = await world();
    try {
      await reviewed(w);
      const sid = await sessionId(w);
      await w.store
        .forOrg(w.orgId)
        .update('session_findings', { status: 'dismissed' })
        .where('session_id', '=', sid)
        .execute();
      for (const t of w.api.threads) t.resolved = true;
      await syncSessionThreads(deps(w), w.orgId, sid);
      for (const t of w.api.threads) t.resolved = false;
      await syncSessionThreads(deps(w), w.orgId, sid);
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['dismissed', 'dismissed']);
      expect(await audits(w, 'finding.resolved_on_host')).toEqual([]);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('trusts a marker only on the first comment of a thread the App started', async () => {
    const w = await world();
    try {
      const { rootId } = await reviewed(w);
      const sid = await sessionId(w);
      const fp = (await findingRows(w))[0]?.fingerprint as string;
      // A stranger replies in the thread quoting the marker, and starts a thread of their own that holds it.
      await w.human(
        'pull_request_review_comment',
        inThread(rootId, `quoting <!-- jury-forge-finding:${fp} -->`, { association: 'NONE' }),
      );
      const stranger = w.api.threads[0];
      expect(stranger).toBeDefined();
      // A forged thread: the first comment is not the App's.
      w.api.threads.push({ ...(stranger as object), id: 'PRRT_forged', resolved: true } as never);
      w.api.comments.push({
        ...(w.api.comments[0] as object),
        id: 777001,
        threadId: 'PRRT_forged',
        author: { login: 'mallory', type: 'User', id: 66 },
        body: `x\n<!-- jury-forge-finding:${fp} -->`,
      } as never);
      expect(await syncSessionThreads(deps(w), w.orgId, sid)).toMatchObject({ resolved: 0 });
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['open', 'open']);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('does nothing before the App exists, and the cron skips a session it cannot read without stopping the rest', async () => {
    const w = await world();
    try {
      await reviewed(w);
      const sid = await sessionId(w);
      for (const t of w.api.threads) t.resolved = true;
      expect(
        await syncSessionThreads({ ...deps(w), botLogin: async () => null }, w.orgId, sid),
      ).toMatchObject({ resolved: 0, unchanged: 0 });
      expect((await findingRows(w)).map((f) => f.status)).toEqual(['open', 'open']);
      // The cron path: the session is found, read, and synced.
      expect(await syncAllSessions(deps(w), w.orgId)).toEqual({
        sessions: 1,
        resolved: 2,
        reopened: 0,
        failed: 0,
      });
      // A host that cannot be read is counted, not thrown.
      const broken = {
        ...w.forge,
        listReviewThreads: async () => {
          throw new Error('boom');
        },
      } as typeof w.forge;
      await w.store
        .forOrg(w.orgId)
        .update('session_findings', { status: 'open' })
        .where('session_id', '=', sid)
        .execute();
      expect(
        await syncAllSessions({ ...deps(w), forgeFor: async () => broken }, w.orgId),
      ).toMatchObject({ sessions: 1, failed: 1 });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('a turn reads a resolve that happened since the last one, before it starts', async () => {
    const w = await world();
    try {
      await reviewed(w);
      for (const t of w.api.threads) t.resolved = true;
      // A reply in the (resolved) thread starts a reply turn; the job syncs first.
      const { rootId } = {
        rootId: Number(
          (
            await w.store
              .forOrg(w.orgId)
              .selectFrom('session_findings')
              .select('external_id')
              .executeTakeFirstOrThrow()
          ).external_id,
        ),
      };
      await w.human('pull_request_review_comment', inThread(rootId, 'Why was this flagged?'));
      await until(async () => (await findingRows(w)).every((f) => f.status === 'resolved'));
      await until(async () => (await replyTurns(w)).every((t) => t.status === 'completed'));
    } finally {
      await w.stop();
    }
  }, 120_000);
});
