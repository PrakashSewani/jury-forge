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
import { startReview } from './review-start.ts';
import { TURN_TASK, turnJobHandler, turnJobSpec } from './turn-job.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };
const HEAD = '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c';
const BASE = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const BOT = 'jury-forge[bot]';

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
  onCall?: (n: number) => void | Promise<void>;
  fail?: (n: number) => Error | null;
}

async function world(over: { diff?: string; diffPaths?: string[]; script?: Partial<Script> } = {}) {
  const name = `wp134_${++databases}`;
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
  const gateway: ModelGateway = {
    async complete(input) {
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

interface CheckView {
  status: string;
  conclusion?: string;
  output: { title: string; summary: string };
}
const check = (w: Awaited<ReturnType<typeof world>>) => w.api.checkRuns[0] as unknown as CheckView;
const phases = (w: Awaited<ReturnType<typeof world>>) =>
  w.api.requests
    .filter((r) => r.method === 'PATCH' && r.path.includes('/check-runs/'))
    .map(
      (r) =>
        `${r.body['status']}:${(r.body['output'] as { title?: string } | undefined)?.title ?? ''}`,
    );

describe.runIf(runtime)('a review, from request to published (WP 1-34)', () => {
  it('EXIT: posts one comment review with the grounded findings inline, completes the Check Run, and records the lot', async () => {
    const w = await world();
    try {
      const started = await w.request();
      expect(started.outcome).toBe('turn');
      const turn = await finished(w);
      expect(turn).toMatchObject({ status: 'completed', stop_reason: null });

      // One review, a plain comment review, for the head commit: the two grounded findings inline, the invented one gone.
      expect(w.api.reviews).toHaveLength(1);
      const reviewRequest = w.api.requests.find(
        (r) => r.method === 'POST' && r.path.endsWith('/reviews'),
      );
      expect(reviewRequest?.body).toMatchObject({ commit_id: HEAD, event: 'COMMENT' });
      const comments = reviewRequest?.body['comments'] as {
        path: string;
        line: number;
        body: string;
      }[];
      expect(comments.map((c) => [c.path, c.line])).toEqual([
        ['src/orders.ts', 2],
        ['src/orders.ts', 3],
      ]);
      expect(comments[0]?.body).toContain('**High: Input is not validated**');
      expect(String(reviewRequest?.body['body'])).toMatch(
        /^\*\*2 findings\.\*\*\nReviewed the only changed file\./,
      );
      expect(String(reviewRequest?.body['body'])).toContain('Reviewed by Correctness');

      // The Check Run went queued, then through the phases, and ended completed and neutral, with the counts.
      expect(w.api.checkRuns).toHaveLength(1);
      expect(phases(w)).toEqual([
        'in_progress:Jury Forge: reviewing',
        'in_progress:Jury Forge: reviewing',
        'in_progress:Jury Forge: reviewing',
        'in_progress:Jury Forge: publishing',
        'completed:Jury Forge: review posted',
      ]);
      expect(check(w)).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: { title: 'Jury Forge: review posted' },
      });
      expect(check(w).output.summary).toMatch(/^1 blocking, 1 advisory · 2 findings · \d+ s$/);
      // The progress comment became the posted message.
      expect(
        w.api.comments.filter(
          (c) => c.author.login === BOT && c.issue === 7 && c.body.includes('jury-forge-progress'),
        ),
      ).toHaveLength(1);
      expect(w.api.comments.find((c) => c.body.includes('jury-forge-progress'))?.body).toContain(
        '## Jury Forge review posted',
      );

      // The findings, the fingerprints, and the coverage manifest are recorded, with the host's comment ids.
      const findings = await w.store
        .forOrg(w.orgId)
        .selectFrom('session_findings')
        .select(['fingerprint', 'file', 'line', 'severity', 'status', 'external_id'])
        .orderBy('line')
        .execute();
      expect(findings.map((f) => [f.file, f.line, f.severity, f.status])).toEqual([
        ['src/orders.ts', 2, 'high', 'open'],
        ['src/orders.ts', 3, 'critical', 'open'],
      ]);
      expect(
        findings.every((f) => f.external_id !== null && /^[0-9a-f]{64}$/.test(f.fingerprint)),
      ).toBe(true);
      expect(
        await w.store
          .forOrg(w.orgId)
          .selectFrom('finding_fingerprints')
          .select('fingerprint')
          .execute(),
      ).toHaveLength(2);
      const manifest = await w.store
        .forOrg(w.orgId)
        .selectFrom('coverage_manifests')
        .select('files')
        .executeTakeFirstOrThrow();
      expect(manifest.files).toEqual([
        expect.objectContaining({ path: 'src/orders.ts', state: 'reviewed' }),
      ]);
      const session = await w.store
        .forOrg(w.orgId)
        .selectFrom('pr_sessions')
        .select(['state', 'needs_human_reason'])
        .executeTakeFirstOrThrow();
      expect(session).toMatchObject({ state: 'active', needs_human_reason: null });
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('IDEMPOTENT: a worker lost right after posting the review posts no second one on the retry', async () => {
    const w = await world();
    try {
      w.losing((step, attempt) => {
        if (step === 'publish' && attempt === 1) throw new Error('worker lost after posting');
      });
      await w.request();
      const turn = await finished(w);
      expect(turn.status).toBe('completed');
      expect(w.api.reviews).toHaveLength(1);
      expect(
        w.api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/reviews')),
      ).toHaveLength(1);
      // The model was asked once: the steps before the loss were kept and not redone.
      expect(w.calls()).toBe(1);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_findings').select('id').execute(),
      ).toHaveLength(2);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('coverage_manifests').select('id').execute(),
      ).toHaveLength(1);
      expect(check(w)).toMatchObject({ status: 'completed', conclusion: 'neutral' });
      expect(
        await w.store
          .forOrg(w.orgId)
          .selectFrom('audit_events')
          .select('id')
          .where('action', '=', 'review.recorded')
          .execute(),
      ).toHaveLength(1);
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('a clean review of a whole change says no issues found, and a partial one never does', async () => {
    const clean = await world({
      script: { answer: () => ({ summary: 'Nothing wrong.', findings: [] }) },
    });
    try {
      await clean.request();
      expect((await finished(clean)).status).toBe('completed');
      const body = String(
        clean.api.requests.find((r) => r.method === 'POST' && r.path.endsWith('/reviews'))?.body[
          'body'
        ],
      );
      expect(body.split('\n')[0]).toBe('**No issues found.**');
      expect(check(clean).output.summary).toMatch(/^0 blocking, 0 advisory · 0 findings/);
    } finally {
      await clean.stop();
    }
    // A change far over the model's budget: the file is summarised, not read, so nothing is reviewed at all.
    const huge = [
      'diff --git a/src/big.ts b/src/big.ts',
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1 +1,3000 @@',
      '-old',
      ...Array.from(
        { length: 3000 },
        (_, i) => `+const v${i} = compute(${i}) + another(${i}) + more(${i});`,
      ),
      '',
    ].join('\n');
    const partial = await world({ diff: huge, diffPaths: ['src/big.ts'] });
    try {
      // A tiny window: the cap is below the fixed prompt, so only a summary line fits.
      await partial.store
        .forOrg(partial.orgId)
        .update('provider_models', { context_window: 5_000 })
        .execute();
      await partial.request();
      const turn = await finished(partial);
      expect(turn.status).toBe('failed');
      expect(turn.stop_reason).toBe('nothing_to_review');
      expect(partial.api.reviews).toEqual([]);
      expect(check(partial)).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: { title: 'Jury Forge: review failed' },
      });
      expect(check(partial).output.summary).toMatch(
        /nothing in this pull request that could be reviewed/,
      );
      expect(partial.calls()).toBe(0);
    } finally {
      await partial.stop();
    }
  }, 120_000);

  it('a change of only generated files has nothing to review: no model call, no review, an honest Check Run', async () => {
    const lock = [
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '@@ -1 +1,2 @@',
      '-a',
      '+b',
      '+c',
      '',
    ].join('\n');
    const w = await world({ diff: lock, diffPaths: ['pnpm-lock.yaml'] });
    try {
      await w.request();
      const turn = await finished(w);
      expect(turn).toMatchObject({ status: 'failed', stop_reason: 'nothing_to_review' });
      expect(w.calls()).toBe(0);
      expect(w.api.reviews).toEqual([]);
      expect(check(w).output.summary).toMatch(
        /Generated, binary, and secret-bearing files are not read/,
      );
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('posts without inline comments, saying so, when GitHub will not take them', async () => {
    // The host's diff does not list the file the findings are on, so it refuses every inline comment.
    const w = await world({ diffPaths: ['elsewhere.ts'] });
    try {
      await w.request();
      expect((await finished(w)).status).toBe('completed');
      expect(w.api.reviews).toHaveLength(1);
      const body = String(
        w.api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/reviews')).at(-1)
          ?.body['body'],
      );
      expect(body).toContain(
        'GitHub did not accept the inline comments, so every finding is listed above instead.',
      );
      expect(body).toContain('Input is not validated');
      expect(w.api.comments.filter((c) => c.threadId !== null)).toEqual([]);
      const findings = await w.store
        .forOrg(w.orgId)
        .selectFrom('session_findings')
        .select('external_id')
        .execute();
      expect(findings).toHaveLength(2);
      expect(findings.every((f) => f.external_id === null)).toBe(true);
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('posts nothing about commits that stopped being the pull request’s while it ran', async () => {
    // While the model is thinking, someone pushes.
    let w: Awaited<ReturnType<typeof world>> | undefined;
    w = await world({
      script: {
        onCall: () => {
          const pull = w?.api.pulls.get(7);
          if (pull !== undefined) pull.headSha = 'e'.repeat(40);
        },
      },
    });
    try {
      await w.request();
      const turn = await finished(w);
      expect(turn).toMatchObject({ status: 'failed', stop_reason: 'head_moved' });
      expect(w.api.reviews).toEqual([]);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_findings').select('id').execute(),
      ).toEqual([]);
      expect(check(w).output.summary).toMatch(/changed while the review ran/);
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('a retry after the worker was lost before the Check Run was completed still completes it', async () => {
    const w = await world();
    try {
      await w.request();
      const turn = await finished(w);
      expect(check(w).output.title).toBe('Jury Forge: review posted');
      // The worker was lost after finishing the turn and before telling the Check Run: on the host and in our
      // record the check is still mid-flight, and the queue runs the job again.
      const run = w.api.checkRuns[0] as Record<string, unknown>;
      run['status'] = 'in_progress';
      run['conclusion'] = undefined;
      run['output'] = {
        title: 'Jury Forge: publishing',
        summary: 'Grounding and posting the review…',
      };
      await w.store.forOrg(w.orgId).update('check_runs', { last_view_hash: null }).execute();
      await w.queue.enqueue(turnJobSpec(w.orgId, turn.id, turn.session_id));
      await settled(w);
      expect(check(w)).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: { title: 'Jury Forge: review posted' },
      });
      expect(check(w).output.summary).toMatch(/^1 blocking, 1 advisory · 2 findings · \d+ s$/);
      // Nothing else was redone: one review, the model asked once.
      expect(w.api.reviews).toHaveLength(1);
      expect(w.calls()).toBe(1);
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('retries a provider that is rate limiting, without telling the Check Run it failed, and then posts', async () => {
    const w = await world({
      script: {
        fail: (n) => (n === 1 ? new StepFailure('transient', 'provider_rate_limited') : null),
      },
    });
    try {
      await w.request();
      const turn = await finished(w);
      expect(turn.status).toBe('completed');
      expect(w.calls()).toBe(2);
      expect(w.api.reviews).toHaveLength(1);
      expect(phases(w).some((x) => x.includes('review failed'))).toBe(false);
      expect(check(w)).toMatchObject({
        conclusion: 'neutral',
        output: { title: 'Jury Forge: review posted' },
      });
    } finally {
      await w.stop();
    }
  }, 90_000);

  it('a refused provider key ends the turn and the Check Run says what to do, with no provider text', async () => {
    const w = await world({
      script: { fail: () => new StepFailure('terminal', 'provider_auth_failed') },
    });
    try {
      await w.request();
      const turn = await finished(w);
      expect(turn).toMatchObject({ status: 'failed', stop_reason: 'provider_auth_failed' });
      expect(w.api.reviews).toEqual([]);
      expect(check(w)).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: { title: 'Jury Forge: review failed' },
      });
      expect(check(w).output.summary).toBe(
        'The model provider refused the key. Check the provider key on the Providers page, then request the review again.',
      );
    } finally {
      await w.stop();
    }
  }, 90_000);
});
