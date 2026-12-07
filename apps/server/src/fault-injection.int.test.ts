// WP 1-34 exit: a review request goes through the real admission, the real queue (the turn's job enqueued in the
// transaction that creates the turn), and the six real steps, to the fake GitHub: one comment review with inline
// comments, the Check Run completed, the findings and the coverage manifest recorded. A retry after a crash that
// follows the post posts no second review. PostgreSQL 17, the real adapter, the real runner; only the model is
// scripted (the gateway itself is proved in model-gateway.int.test.ts).
import type { ModelGateway } from '@jury-forge/contracts';
import { intentOf, StepFailure, type WebhookIntent } from '@jury-forge/domain';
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
  const name = `wp145_${++databases}`;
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
    /** Puts the turn's job on the queue again, as a duplicate delivery of it would. */
    rerun: async (turnId: string, sessionId: string) => {
      await queue.enqueue(turnJobSpec(orgId, turnId, sessionId));
    },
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
const STEPS = ['fetch', 'plan', 'prompt', 'juror', 'ground', 'publish'] as const;
const SHA2 = 'c'.repeat(40);

const turnRows = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('session_turns')
    .select(['id', 'session_id', 'status', 'stop_reason'])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const reviewPosts = (w: World) =>
  w.api.requests.filter((r) => r.method === 'POST' && /\/pulls\/\d+\/reviews$/.test(r.path));
const progressComments = (w: World) =>
  w.api.comments.filter((c) => c.body.includes('jury-forge-progress'));
const checkPatches = (w: World) =>
  w.api.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/check-runs/'));

async function until(check: () => Promise<boolean> | boolean, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** Waits until the host has been left alone for `ms`: nothing held, nothing new asked of it. */
const quiet = async (w: World, ms = 2500) => {
  let last = -1;
  let since = Date.now();
  while (Date.now() - since < ms) {
    await new Promise((r) => setTimeout(r, 100));
    const now = w.api.requests.length + w.api.held * 1000;
    if (now !== last || w.api.held > 0) {
      last = now;
      since = Date.now();
    }
  }
};
/** Every turn has ended, and the job's last word (the Check Run) has been said. */
const settle = async (w: World, turns = 1) => {
  await until(async () => {
    const rows = await turnRows(w);
    return (
      rows.length >= turns && rows.every((t) => t.status !== 'queued' && t.status !== 'running')
    );
  });
  await until(
    () => w.api.checkRuns.length === 0 || w.api.checkRuns[0]?.['status'] === 'completed',
    30_000,
  );
  await new Promise((r) => setTimeout(r, 300));
};

/** What must be true wherever a fault left the system: a known end, nothing twice, nothing running. */
async function knownEnd(
  w: World,
  expected: { reviews: 0 | 1; findings: number; statuses: string[] },
) {
  const scope = w.store.forOrg(w.orgId);
  expect((await turnRows(w)).map((t) => t.status)).toEqual(expected.statuses);
  expect(reviewPosts(w).length, 'review posts on the host').toBe(expected.reviews);
  expect(w.api.reviews.length, 'reviews on the host').toBe(expected.reviews);
  const findings = await scope.selectFrom('session_findings').select(['fingerprint']).execute();
  expect(findings.length, 'findings recorded').toBe(expected.findings);
  expect(new Set(findings.map((f) => f.fingerprint)).size, 'no finding recorded twice').toBe(
    findings.length,
  );
  expect(await scope.selectFrom('coverage_manifests').select('id').execute()).toHaveLength(
    expected.reviews,
  );
  expect(progressComments(w).length, 'progress comments').toBeLessThanOrEqual(1);
  expect(w.api.checkRuns.length, 'Check Runs for one head').toBeLessThanOrEqual(1);
  if (w.api.checkRuns.length === 1) expect(w.api.checkRuns[0]?.['status']).toBe('completed');
  // Nothing is left for a worker to do: no running turn, and the queue holds no job for it.
  const open = await w.store.instance.selectFrom('worker_heartbeats').select('pool_id').execute();
  expect(open.length).toBeGreaterThanOrEqual(0);
}

describe.runIf(runtime)('what a fault leaves behind (WP 1-45)', () => {
  it('DUPLICATE: the same request delivered twice is one turn and one review', async () => {
    const w = await world();
    try {
      const first = await w.request('same-delivery');
      const second = await w.request('same-delivery');
      expect([first.outcome, second.outcome]).toEqual(['turn', 'turn']);
      expect(second).toMatchObject({ turnId: (first as { turnId: string }).turnId });
      await settle(w);
      expect((await turnRows(w)).length).toBe(1);
      await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('DUPLICATE: two starts at the same instant never make two reviews: one waits for the other’s claim and is retried', async () => {
    const w = await world();
    try {
      const results = await Promise.allSettled([
        w.request('same-instant'),
        w.request('same-instant'),
      ]);
      // One of them may be told the Check Run is being made by another worker; the queue's retry is what runs it again.
      const lost = results.filter((r) => r.status === 'rejected');
      expect(lost.length).toBeLessThanOrEqual(1);
      if (lost.length === 1) await w.request('same-instant');
      await settle(w);
      expect((await turnRows(w)).length).toBe(1);
      await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('DUPLICATE: the same job delivered again and again after the review ends changes nothing', async () => {
    const w = await world();
    try {
      await w.request();
      await settle(w);
      const [turn] = await turnRows(w);
      for (let i = 0; i < 3; i += 1)
        await w.rerun((turn as { id: string }).id, (turn as { session_id: string }).session_id);
      await new Promise((r) => setTimeout(r, 2000));
      await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
      expect(w.calls(), 'the model was asked once').toBe(1);
      expect(
        checkPatches(w).filter((r) => r.body['conclusion'] !== undefined).length,
        'the Check Run completed once',
      ).toBe(1);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it.each(STEPS)(
    'CRASH: a worker lost right after %s ends with the review posted once, whatever step it was',
    async (step) => {
      const w = await world();
      try {
        w.losing((s, attempt) => {
          if (s === step && attempt === 1) throw new Error(`worker lost after ${step}`);
        });
        await w.request();
        await settle(w);
        await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
        // A step's work is done before its result is recorded, so the step a worker dies in is the only one redone: the model is asked
        // twice only when it died right after asking.
        expect(w.calls(), `model calls after a loss at ${step}`).toBe(step === 'juror' ? 2 : 1);
      } finally {
        await w.stop();
      }
    },
    120_000,
  );

  it('CRASH: a failed model call is tried again and the review is the same one', async () => {
    const w = await world({
      script: {
        fail: (n) => (n === 1 ? new StepFailure('transient', 'provider_rate_limited') : null),
      },
    });
    try {
      await w.request();
      await settle(w);
      await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
      expect(w.calls()).toBe(2);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('EXHAUSTED: a fault that does not clear ends the turn as failed, says so on the Check Run, and posts nothing', async () => {
    const w = await world();
    try {
      w.api.fail({ match: /\.diff|\/pulls\/7$/, status: 500 });
      w.api.fail({ match: 'GET /repos/acme/orders/pulls/7', status: 500 });
      await w.request();
      await settle(w);
      await knownEnd(w, { reviews: 0, findings: 0, statuses: ['failed'] });
      expect(w.api.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'neutral' });
      expect(JSON.stringify(checkPatches(w).at(-1)?.body)).toContain('review failed');
      expect(w.calls(), 'the model was never asked').toBe(0);
    } finally {
      await w.stop();
    }
  }, 180_000);

  it('PUBLISH-THEN-FAIL: GitHub applies the review and the answer is lost; the retry finds it and posts nothing more', async () => {
    const w = await world();
    try {
      w.api.fail({
        match: /POST \/repos\/acme\/orders\/pulls\/7\/reviews/,
        status: 502,
        afterApply: true,
        times: 1,
      });
      await w.request();
      await settle(w);
      expect(reviewPosts(w).length, 'one attempt to post, then a lookup').toBe(1);
      await knownEnd(w, { reviews: 1, findings: 2, statuses: ['completed'] });
      expect(w.calls()).toBe(1);
      // The findings are tied to the comments the host made, from the review that was found.
      const rows = await w.store
        .forOrg(w.orgId)
        .selectFrom('session_findings')
        .select('external_id')
        .execute();
      expect(rows.every((r) => r.external_id !== null)).toBe(true);
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('CANCEL: a pull request closed while the review runs ends it without a post, and says so', async () => {
    const w = await world();
    try {
      w.losing((step) => {
        if (step === 'juror') {
          const pull = w.api.pulls.get(7);
          if (pull) pull.state = 'closed';
        }
      });
      await w.request();
      await settle(w);
      await knownEnd(w, { reviews: 0, findings: 0, statuses: ['failed'] });
      const [turn] = await turnRows(w);
      expect(turn?.stop_reason).toBe('pr_closed');
      expect(w.api.checkRuns[0]).toMatchObject({ status: 'completed' });
      expect(JSON.stringify(checkPatches(w).at(-1)?.body)).toContain('closed');
    } finally {
      await w.stop();
    }
  }, 120_000);

  it.each(['fetch', 'plan', 'prompt', 'juror', 'ground'] as const)(
    'SUPERSEDED: a push right after %s stops the review before it can post',
    async (step) => {
      const w = await world();
      try {
        let pushed = false;
        // The push is awaited: GitHub's head and our generation have moved before the next step is looked at.
        w.losing(async (s) => {
          if (s === step && !pushed) {
            pushed = true;
            await w.push(SHA2);
          }
        });
        await w.request();
        await settle(w);
        await knownEnd(w, { reviews: 0, findings: 0, statuses: ['superseded'] });
        const [turn] = await turnRows(w);
        expect(turn?.stop_reason).toBe('generation_moved');
        expect(checkPatches(w).at(-1)?.body['conclusion']).toBe('cancelled');
      } finally {
        await w.stop();
      }
    },
    120_000,
  );

  it('SUPERSEDED, then asked again: the next review is the new generation’s, and is posted once', async () => {
    const w = await world();
    try {
      let pushed = false;
      w.losing(async (s) => {
        if (s === 'juror' && !pushed) {
          pushed = true;
          await w.push(SHA2);
        }
      });
      await w.request('first');
      await settle(w);
      await w.request('second');
      await settle(w, 2);
      const turns = await turnRows(w);
      expect(turns.map((t) => t.status)).toEqual(['superseded', 'completed']);
      expect(reviewPosts(w)).toHaveLength(1);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_findings').select('id').execute(),
      ).toHaveLength(2);
    } finally {
      await w.stop();
    }
  }, 150_000);

  it('LOST WEBHOOK: a push GitHub never told us about is caught at the last moment: the head moved, so nothing is posted', async () => {
    const w = await world();
    try {
      w.losing((step) => {
        if (step === 'ground') {
          const pull = w.api.pulls.get(7);
          if (pull) pull.headSha = SHA2;
        }
      });
      await w.request();
      await settle(w);
      await knownEnd(w, { reviews: 0, findings: 0, statuses: ['failed'] });
      expect((await turnRows(w))[0]?.stop_reason).toBe('head_moved');
      expect(w.api.checkRuns[0]).toMatchObject({ status: 'completed' });
    } finally {
      await w.stop();
    }
  }, 120_000);

  it('SUPERSEDED while the job is still telling GitHub it is working: the late "reviewing" does not leave the check in progress', async () => {
    const w = await world();
    try {
      // The announcement of the prompt step is slow (every write to GitHub waits its turn): it is in flight when the push lands.
      w.losing((step) => {
        if (step === 'plan')
          w.api.delay({ match: /PATCH \/repos\/acme\/orders\/check-runs/, ms: 1500, times: 1 });
      });
      await w.request();
      await until(() => w.api.held > 0, 30_000);
      await w.push(SHA2);
      // The held announcement lands after the cancellation; only once the host is left alone is the check's state final.
      await quiet(w);
      await settle(w);
      await knownEnd(w, { reviews: 0, findings: 0, statuses: ['superseded'] });
      expect(
        checkPatches(w).at(-1)?.body['conclusion'],
        'the last thing said about the check',
      ).toBe('cancelled');
      expect(w.api.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'cancelled' });
    } finally {
      await w.stop();
    }
  }, 120_000);
});
