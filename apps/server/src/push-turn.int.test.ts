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
import { handlePush } from './push-handling.ts';
import { handleReply } from './reply-trigger.ts';
import { startReview } from './review-start.ts';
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
  const name = `wp139_${++databases}`;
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
    /** A `synchronize` event for the pull request, as the worker's ingest handles it. */
    push: (headSha: string, over: { pr?: number } = {}) =>
      handlePush(
        { store, forgeFor: async () => forge, botLogin: async () => BOT, writeIntervalMs: 5 },
        orgId,
        intentOf(
          'pull_request',
          p.pullRequestEvent('synchronize', {
            pr: {
              number: over.pr ?? 7,
              head: { sha: headSha, ref: 'feature', repo: { id: 4242, fork: false } },
            },
            extra: { number: over.pr ?? 7 },
          }),
        ) as Extract<WebhookIntent, { kind: 'pr_pushed' }>,
      ),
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
async function settled(w: Awaited<ReturnType<typeof world>>, ms = 60_000) {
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
const SHA2 = 'a'.repeat(40);
const turns = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_turns')
    .select(['id', 'generation', 'status', 'stop_reason', 'intent'])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const reviewsPosted = (w: World) =>
  w.api.requests.filter((r) => r.method === 'POST' && /\/pulls\/\d+\/reviews$/.test(r.path));
const checkTitles = (w: World) =>
  w.api.requests
    .filter((r) => r.method === 'PATCH' && r.path.includes('/check-runs/'))
    .map(
      (r) =>
        `${r.body['status']}:${(r.body['output'] as { title?: string } | undefined)?.title ?? ''}`,
    );
async function until(check: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.runIf(runtime)('a push stops a stale review (WP 1-39)', () => {
  it('EXIT: a review in flight when the pull request is pushed never publishes, and its Check Run says why', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atModel = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const w = await world({
      script: {
        onCall: async () => {
          reached();
          await gate;
        },
      },
    });
    try {
      await w.request();
      await atModel;
      // The juror is mid-call. The pull request is pushed.
      const out = await w.push(SHA2);
      expect(out).toMatchObject({ action: 'advanced', generation: 1, superseded: 1 });
      release();
      await until(async () =>
        (await turns(w)).every((t) => t.status !== 'running' && t.status !== 'queued'),
      );
      await new Promise((r) => setTimeout(r, 500));

      const [turn] = await turns(w);
      expect(turn).toMatchObject({
        generation: 0,
        status: 'superseded',
        stop_reason: 'generation_moved',
      });
      // Nothing was published about the old commit, and nothing was recorded for it.
      expect(reviewsPosted(w)).toEqual([]);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_findings').select('id').execute(),
      ).toEqual([]);
      // The old head's Check Run was completed as cancelled, not left in progress.
      expect(checkTitles(w).at(-1)).toBe('completed:Jury Forge: cancelled');
      const cancelled = w.api.requests.filter(
        (r) =>
          r.method === 'PATCH' &&
          r.path.includes('/check-runs/') &&
          r.body['conclusion'] === 'cancelled',
      );
      expect(cancelled).toHaveLength(1);
      expect(JSON.stringify(cancelled[0]?.body)).toContain('newer commit');
    } finally {
      release();
      await w.stop();
    }
  }, 120_000);

  it('a redelivered push moves nothing; a new push moves on again', async () => {
    const w = await world();
    try {
      await w.request();
      await until(async () => (await turns(w)).every((t) => t.status === 'completed'));
      expect(await w.push(SHA2)).toMatchObject({
        action: 'advanced',
        generation: 1,
        superseded: 0,
      });
      expect(await w.push(SHA2)).toEqual({ action: 'ignored', reason: 'unchanged' });
      expect(await w.push('b'.repeat(40))).toMatchObject({ action: 'advanced', generation: 2 });
      const pushes = await w.store
        .forOrg(w.orgId)
        .selectFrom('audit_events')
        .select('id')
        .where('action', '=', 'session.pushed')
        .execute();
      expect(pushes).toHaveLength(2);
      // A finished review is not touched by a push, and its findings stay as they were.
      expect((await turns(w))[0]?.status).toBe('completed');
      expect(
        (
          await w.store.forOrg(w.orgId).selectFrom('session_findings').select('status').execute()
        ).map((f) => f.status),
      ).toEqual(['open', 'open']);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('a push to a pull request with no session starts nothing and creates no session', async () => {
    const w = await world();
    try {
      expect(await w.push(SHA2, { pr: 99 })).toEqual({ action: 'ignored', reason: 'no_session' });
      expect(
        await w.store.forOrg(w.orgId).selectFrom('pr_sessions').select('id').execute(),
      ).toEqual([]);
      expect(await turns(w)).toEqual([]);
      expect(w.api.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('a review requested after a push runs at the new generation and publishes', async () => {
    const w = await world();
    try {
      await w.request('d-1');
      await until(async () => (await turns(w)).every((t) => t.status === 'completed'));
      await w.push(SHA2);
      await w.request('d-2');
      await until(
        async () =>
          (await turns(w)).length === 2 && (await turns(w)).every((t) => t.status === 'completed'),
      );
      expect((await turns(w)).map((t) => t.generation)).toEqual([0, 1]);
      expect(reviewsPosted(w)).toHaveLength(2);
    } finally {
      await w.stop();
    }
  }, 120_000);
});
