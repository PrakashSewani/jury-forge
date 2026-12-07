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
import { readTry, startTry } from './try-review.ts';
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
  const name = `wp143try_${++databases}`;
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
    /** The owner's dry run on pull request 7, as the reviewer API starts it. */
    tryOn: (over: { repo?: string; pr?: number } = {}) =>
      startTry(
        {
          store,
          forgeFor: async () => forge,
          current: CURRENT,
          enqueue: async (tx, t) => {
            await queue.enqueueTx(tx, turnJobSpec(t.orgId, t.turnId, t.sessionId));
          },
        },
        orgId,
        {
          repo: over.repo ?? 'acme/orders',
          prNumber: over.pr ?? 7,
          actor: { login: 'owner', githubId: 1 },
        },
      ),
    readTry: (turnId: string) => readTry(store, orgId, turnId),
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
const turnsOf = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_turns')
    .select(['id', 'status', 'stop_reason', 'intent', 'trigger'])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const untilTurn = async (w: World, id: string, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const t = (await turnsOf(w)).find((x) => x.id === id);
    if (t && !['queued', 'running'].includes(t.status)) return t;
    if (Date.now() > end) throw new Error(`the turn did not finish: ${t?.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const nothingPosted = async (w: World) => {
  expect(w.api.reviews).toEqual([]);
  expect(w.api.comments).toEqual([]);
  expect(w.api.checkRuns).toEqual([]);
  const scope = w.store.forOrg(w.orgId);
  expect(await scope.selectFrom('session_findings').select('id').execute()).toEqual([]);
  expect(await scope.selectFrom('coverage_manifests').select('id').execute()).toEqual([]);
  expect(await scope.selectFrom('check_runs').select('session_id').execute()).toEqual([]);
  // A write is any request that changes something on the host: not a read, a token, or a read-only GraphQL query.
  const writes = w.api.requests.filter(
    (r) =>
      r.method !== 'GET' &&
      !r.path.endsWith('/access_tokens') &&
      !(
        r.path.endsWith('/graphql') &&
        !String((r.body as { query?: string } | null)?.query ?? '').includes('mutation')
      ),
  );
  expect(writes).toEqual([]);
};

describe.runIf(runtime)('"Try on a PR": a dry run (WP 1-43)', () => {
  it('EXIT: runs the real pipeline on a pull request and says what it would post, and posts nothing', async () => {
    const w = await world();
    try {
      const started = await w.tryOn();
      expect(started.outcome).toBe('started');
      const turnId = (started as { turnId: string }).turnId;
      const turn = await untilTurn(w, turnId);
      expect(turn).toMatchObject({ status: 'completed', intent: 'try', trigger: 'ui' });
      const result = await w.readTry(turnId);
      expect(result).toMatchObject({ status: 'completed', repo: 'acme/orders', prNumber: 7 });
      // The scripted model proposed three findings; grounding keeps the real ones and drops the invented one.
      expect(result?.findings.length).toBeGreaterThan(0);
      expect(result?.findings.every((f) => f.evidence !== '' && f.path !== '')).toBe(true);
      expect(result?.counts?.proposed).toBe(3);
      expect(result?.counts?.dropped).toBeGreaterThan(0);
      expect(result?.summary).toBe('Two things.');
      expect(result?.coverageLine).toMatch(/reviewed/i);
      expect(result?.tokens).toBeGreaterThan(0);
      await nothingPosted(w);
      // The pull request's session was not marked, and its head was not recorded as a review's.
      const session = await w.store
        .forOrg(w.orgId)
        .selectFrom('pr_sessions')
        .select(['needs_human_reason', 'head_sha'])
        .executeTakeFirstOrThrow();
      expect(session).toEqual({ needs_human_reason: null, head_sha: null });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('a dry run beside a real review disturbs neither: the review is not closed, and both finish', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atModel = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let first = true;
    const w = await world({
      script: {
        onCall: async () => {
          if (!first) return;
          first = false;
          reached();
          await gate;
        },
      },
    });
    try {
      await w.request();
      await atModel;
      const started = await w.tryOn();
      const tryId = (started as { turnId: string }).turnId;
      // The dry run waits its turn behind the review (one turn at a time for a session) and closes nothing when it starts.
      release();
      const review = (await turnsOf(w)).find((t) => t.intent === 'review');
      expect(review).toBeDefined();
      expect((await untilTurn(w, review?.id as string)).status).toBe('completed');
      expect((await untilTurn(w, tryId)).status).toBe('completed');
      expect(w.api.reviews).toHaveLength(1);
    } finally {
      release();
      await w.stop();
    }
  }, 120_000);

  it('says so, before any work, when the reviewer cannot run, and records nothing about the session', async () => {
    const w = await world();
    try {
      await w.store.forOrg(w.orgId).deleteFrom('model_probes').execute();
      const started = await w.tryOn();
      expect(started).toMatchObject({ outcome: 'not_ready' });
      expect(await turnsOf(w)).toEqual([]);
      const session = await w.store
        .forOrg(w.orgId)
        .selectFrom('pr_sessions')
        .select('needs_human_reason')
        .execute();
      expect(session.every((s) => s.needs_human_reason === null)).toBe(true);
      await nothingPosted(w);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('says an unknown repository and a missing pull request, and starts nothing', async () => {
    const w = await world();
    try {
      expect(await w.tryOn({ repo: 'acme/elsewhere' })).toEqual({ outcome: 'repository_unknown' });
      expect(await w.tryOn({ pr: 999 })).toEqual({ outcome: 'pull_not_found' });
      expect(await turnsOf(w)).toEqual([]);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('reads only dry runs: a real review’s turn id is not one', async () => {
    const w = await world();
    try {
      await w.request();
      const review = await (async () => {
        for (;;) {
          const t = (await turnsOf(w))[0];
          if (t) return t;
          await new Promise((r) => setTimeout(r, 50));
        }
      })();
      expect(await w.readTry(review.id)).toBeNull();
      expect(await w.readTry('00000000-0000-7000-8000-000000000000')).toBeNull();
      await untilTurn(w, review.id);
    } finally {
      await w.stop();
    }
  }, 120_000);
});
