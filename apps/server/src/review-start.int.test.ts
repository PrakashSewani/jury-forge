// WP 1-27: the Check Run lifecycle and the progress comment, from an admitted request to a finished
// review, against PostgreSQL 17 and the fake GitHub API. One Check Run per (session, head SHA); a trigger
// updates it; a retry, a crashed worker, and a race never make a second; the comment is found only among
// the App's own, by marker, and edited.
import { type ForgeAdapter, ForgeError } from '@jury-forge/contracts';
import { intentOf, type WebhookIntent } from '@jury-forge/domain';
import { createGithubForge, createInstallationTokens, createPacedForge } from '@jury-forge/forge';
import {
  type ClaimedDelivery,
  createStore,
  instanceOrgId,
  migrate,
  type Store,
  setBinding,
  writeGateFor,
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
import { createCheckRunReporter, type ReportContext } from './check-run-reporter.ts';
import { startReview } from './review-start.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const CURRENT = { probeVersion: 1, sdkVersion: '7.1.1' };
const SHA = '9f1c2a7d3e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c';
const BOT = 'jury-forge[bot]';
let delivery = 0;

interface World {
  store: Store;
  orgId: string;
  api: FakeGithubApi;
  forge: ForgeAdapter;
  installationId: string;
  repositoryId: string;
  bindReviewer: (over?: { versions?: boolean }) => Promise<void>;
  start: (over?: {
    via?: 'label' | 'check_run';
    deliveryId?: string;
    pr?: Record<string, unknown>;
    forgeFor?: () => Promise<ForgeAdapter | null>;
    commentOnForks?: boolean;
  }) => ReturnType<typeof startReview>;
  stop: () => Promise<void>;
}

async function world(over: { origin?: boolean } = {}): Promise<World> {
  const name = `wp127_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 10 });
  const orgId = await instanceOrgId(store);
  if (over.origin !== false) {
    await writeOriginSetting(store, {
      url: 'https://jury.example.com',
      tlsMode: 'caddy',
      expectedVersion: null,
      actor: { type: 'system' },
    });
  }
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
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const api = await startFakeGithubApi('acme', 'orders');
  api.addPull({ number: 7, headSha: SHA });
  const tokens = createInstallationTokens({ jwt: async () => 'jwt', fetch, apiBase: api.url });
  const forge = createGithubForge({ fetch, tokens, apiBase: api.url });

  const bindReviewer: World['bindReviewer'] = async (o = {}) => {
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
    if (o.versions !== false) {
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
    }
    await setBinding(store, {
      repositoryId: repository.id,
      reviewerId: reviewer.id,
      selection: 'required',
      enabled: true,
      actor: { type: 'system', id: null },
    });
  };

  return {
    store,
    orgId,
    api,
    forge,
    installationId: installation.id,
    repositoryId: repository.id,
    bindReviewer,
    start: (o = {}) => {
      const via = o.via ?? 'label';
      const sender = { login: 'writer', id: 1, type: 'User' };
      const intent = intentOf(
        via === 'label' ? 'pull_request' : 'check_run',
        via === 'label'
          ? p.pullRequestEvent('labeled', {
              label: 'jury:pr-review',
              sender,
              ...(o.pr === undefined ? {} : { pr: o.pr }),
            })
          : { ...p.checkRunRequestedAction('review'), sender },
      ) as Extract<WebhookIntent, { kind: 'review_requested' }>;
      const claimed: ClaimedDelivery = {
        id: `00000000-0000-7000-8000-${String(++delivery).padStart(12, '0')}`,
        deliveryId: o.deliveryId ?? `d-${delivery}`,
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
          forgeFor: o.forgeFor ?? (async () => forge),
          botLogin: async () => BOT,
          sleep: async () => {},
          ...(o.commentOnForks === undefined ? {} : { commentOnForks: o.commentOnForks }),
        },
        orgId,
        { intent, delivery: claimed, untrusted: false },
      );
    },
    stop: async () => {
      await api.stop();
      await store.destroy();
    },
  };
}

const summaryOf = (run: Record<string, unknown> | undefined): string =>
  (run?.['output'] as { summary?: string } | undefined)?.summary ?? '';
const posts = (w: World, suffix: string) =>
  w.api.requests.filter((r) => r.method === 'POST' && r.path.endsWith(suffix));
const patches = (w: World) =>
  w.api.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/check-runs/'));
const sessionOf = async (w: World) =>
  await w.store
    .forOrg(w.orgId)
    .selectFrom('pr_sessions')
    .select(['id', 'generation'])
    .executeTakeFirstOrThrow();

describe.runIf(runtime)('the Check Run lifecycle (WP 1-27)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('runs a review from queued to completed on one Check Run, with the progress comment edited in place', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      const result = await w.start();
      expect(result.outcome).toBe('turn');
      const session = await sessionOf(w);

      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.checkRuns[0]).toMatchObject({
        name: 'Jury Forge',
        head_sha: SHA,
        status: 'queued',
        output: {
          title: 'Jury Forge: queued',
          summary: 'Review requested by writer · mode: pr-review',
        },
        actions: [
          { identifier: 'review', label: 'PR review', description: 'Review this pull request' },
        ],
        external_id: `${session.id}:${SHA}`,
        details_url: `https://jury.example.com/sessions/${session.id}`,
      });
      expect(w.api.comments).toHaveLength(1);
      expect(w.api.comments[0]?.body).toContain(`<!-- jury-forge-progress: ${session.id}:0 -->`);
      expect(w.api.comments[0]?.body).toContain('## Jury Forge is reviewing this PR');

      // The pipeline's steps report each phase for the same session and commit.
      const context: ReportContext = {
        orgId: w.orgId,
        sessionId: session.id,
        generation: 0,
        repo: { installationId: 11, owner: 'acme', name: 'orders' },
        prNumber: 7,
        headSha: SHA,
        trigger: 'label',
        fromFork: false,
      };
      const reporter = createCheckRunReporter({
        store: w.store,
        forge: createPacedForge(w.forge, writeGateFor(w.store, w.orgId, w.installationId), {
          sleep: async () => {},
        }),
        botLogin: BOT,
      });
      await reporter.report(context, { phase: 'started' });
      expect(w.api.checkRuns[0]).toMatchObject({
        status: 'in_progress',
        output: { title: 'Jury Forge: reviewing', summary: 'Routing the jury…' },
        actions: [],
      });
      await reporter.report(context, { phase: 'routed', reviewers: ['Correctness'], files: 6 });
      expect(w.api.checkRuns[0]).toMatchObject({
        output: { summary: '1 reviewer: Correctness · 6 files' },
      });
      await reporter.report(context, { phase: 'running', done: 0, total: 1, findings: 0 });
      await reporter.report(context, { phase: 'publishing' });
      expect(w.api.checkRuns[0]).toMatchObject({ output: { title: 'Jury Forge: publishing' } });
      await reporter.report(context, {
        phase: 'done',
        blocking: 0,
        advisory: 2,
        findings: 2,
        seconds: 45,
      });
      expect(w.api.checkRuns[0]).toMatchObject({
        status: 'completed',
        conclusion: 'neutral',
        output: {
          title: 'Jury Forge: review posted',
          summary: '0 blocking, 2 advisory · 2 findings · 45 s',
        },
      });

      // Still one check and one comment, edited: no second of either.
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.comments).toHaveLength(1);
      expect(w.api.comments[0]?.body).toContain('## Jury Forge review posted');
      expect(posts(w, '/check-runs')).toHaveLength(1);
      expect(posts(w, '/comments')).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('a Check Run action gets the check and no progress comment', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      await w.start({ via: 'check_run' });
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.comments).toHaveLength(0);
    } finally {
      await w.stop();
    }
  });

  it('a second trigger for the same commit updates the existing Check Run and says nothing it already said', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      await w.start();
      const writes = w.api.requests.filter(
        (r) => r.method !== 'GET' && !r.path.includes('access_tokens'),
      ).length;
      await w.start();
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.comments).toHaveLength(1);
      expect(posts(w, '/check-runs')).toHaveLength(1);
      // The same words again are not sent again.
      expect(patches(w)).toHaveLength(0);
      expect(
        w.api.requests.filter((r) => r.method !== 'GET' && !r.path.includes('access_tokens'))
          .length,
      ).toBe(writes + 1);
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_turns').select('id').execute(),
      ).toHaveLength(2);
    } finally {
      await w.stop();
    }
  });

  it('a retried delivery makes no second turn, no second Check Run, and no second comment', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      const first = await w.start({ deliveryId: 'same-delivery' });
      const again = await w.start({ deliveryId: 'same-delivery' });
      expect(again).toMatchObject({
        outcome: 'turn',
        turnId: (first as { turnId: string }).turnId,
      });
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_turns').select('id').execute(),
      ).toHaveLength(1);
      expect(posts(w, '/check-runs')).toHaveLength(1);
      expect(posts(w, '/comments')).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('a worker that died after creating the check on the host finds it and does not make another', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      await w.start();
      const session = await sessionOf(w);
      // The crash: the host has the check, the row never got its id and its claim is old.
      await w.store
        .forOrg(w.orgId)
        .update('check_runs', {
          external_check_run_id: null,
          last_view_hash: null,
          claimed_at: new Date(Date.now() - 5 * 60_000),
        })
        .where('session_id', '=', session.id)
        .execute();
      await w.start();
      expect(w.api.checkRuns).toHaveLength(1);
      expect(posts(w, '/check-runs')).toHaveLength(1);
      const row = await w.store
        .forOrg(w.orgId)
        .selectFrom('check_runs')
        .select('external_check_run_id')
        .where('session_id', '=', session.id)
        .executeTakeFirstOrThrow();
      expect(Number(row.external_check_run_id)).toBe(w.api.checkRuns[0]?.['id']);
    } finally {
      await w.stop();
    }
  });

  it('while another worker is creating the check, waits (a retry) rather than make a second', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      await w.start();
      const session = await sessionOf(w);
      await w.store
        .forOrg(w.orgId)
        .update('check_runs', { external_check_run_id: null, claimed_at: new Date() })
        .where('session_id', '=', session.id)
        .execute();
      const error = await w.start().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForgeError);
      expect(error).toMatchObject({ code: 'conflict' });
      expect(posts(w, '/check-runs')).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('two requests at once make one Check Run', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      const results = await Promise.allSettled([w.start(), w.start(), w.start()]);
      // Whoever lost the claim is asked to retry; none makes a second check.
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(posts(w, '/check-runs')).toHaveLength(1);
      expect(w.api.checkRuns).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('with no reviewer bound: action_required and the remedy, a fallback comment, and no turn, for either trigger', async () => {
    const w = await world();
    try {
      const result = await w.start({ via: 'check_run' });
      expect(result).toMatchObject({ outcome: 'fallback', fallback: 'no_bindings' });
      expect(w.api.checkRuns[0]).toMatchObject({
        status: 'completed',
        conclusion: 'action_required',
        output: { title: 'Jury Forge: configuration needed' },
      });
      expect(summaryOf(w.api.checkRuns[0])).toMatch(
        /Choose the reviewer’s model on the Reviewer page/,
      );
      expect(w.api.comments).toHaveLength(1);
      expect(w.api.comments[0]?.body).toContain('## Jury Forge needs configuration');
      expect(
        await w.store.forOrg(w.orgId).selectFrom('session_turns').select('id').execute(),
      ).toEqual([]);
    } finally {
      await w.stop();
    }
  });

  it('a required reviewer that cannot run is action_required too, and says to open the session', async () => {
    const w = await world();
    try {
      await w.bindReviewer({ versions: false });
      expect(await w.start()).toMatchObject({
        outcome: 'fallback',
        fallback: 'required_unavailable',
      });
      expect(w.api.checkRuns[0]).toMatchObject({ conclusion: 'action_required' });
      expect(summaryOf(w.api.checkRuns[0])).toMatch(/Open the session/);
    } finally {
      await w.stop();
    }
  });

  it('edits only a comment the App wrote: a user’s copy of the marker is left alone', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      const first = await w.start();
      const session = (first as { sessionId: string }).sessionId;
      const marker = `<!-- jury-forge-progress: ${session}:0 -->`;
      // A user posts the marker first on a fresh pull request: the App still posts its own.
      w.api.clear();
      w.api.addPull({ number: 7, headSha: SHA });
      w.api.comments.push({
        id: 1,
        issue: 7,
        threadId: null,
        reviewId: null,
        path: null,
        line: null,
        body: `${marker} hijack`,
        author: { login: 'mallory', type: 'User' },
        createdAt: new Date().toISOString(),
      });
      await w.store.forOrg(w.orgId).deleteFrom('check_runs').execute();
      await w.start({ deliveryId: 'later' });
      const mallory = w.api.comments.find((c) => c.author.login === 'mallory');
      expect(mallory?.body).toBe(`${marker} hijack`);
      expect(w.api.comments.filter((c) => c.author.login === BOT)).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('on a fork where policy says no comments, the Check Run still reports and no comment is posted', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      await w.start({
        commentOnForks: false,
        pr: { head: { sha: SHA, ref: 'evil', repo: { id: 999, fork: true } } },
      });
      expect(w.api.checkRuns).toHaveLength(1);
      expect(w.api.comments).toHaveLength(0);
    } finally {
      await w.stop();
    }
  });

  it('builds the details link from the stored origin, and leaves it out when there is none', async () => {
    const w = await world({ origin: false });
    try {
      await w.bindReviewer();
      await w.start();
      expect(w.api.checkRuns[0]).not.toHaveProperty('details_url');
      expect(w.api.comments[0]?.body).not.toContain('Session detail');
    } finally {
      await w.stop();
    }
  });

  it('reads the head commit from the host when the event did not carry it', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      // A label event without a head commit.
      await w.start({ pr: { head: undefined } });
      expect(w.api.checkRuns[0]).toMatchObject({ head_sha: SHA });
      expect(
        w.api.requests.some((r) => r.method === 'GET' && r.path === '/repos/acme/orders/pulls/7'),
      ).toBe(true);
    } finally {
      await w.stop();
    }
  });

  it('records the turn and posts nothing when the GitHub App does not exist yet', async () => {
    const w = await world();
    try {
      await w.bindReviewer();
      const result = await w.start({ forgeFor: async () => null });
      expect(result.outcome).toBe('turn');
      expect(w.api.requests).toEqual([]);
    } finally {
      await w.stop();
    }
  });

  it('prints no machine code in anything it posts', async () => {
    const w = await world();
    try {
      await w.start({ via: 'label' });
      await w.bindReviewer({ versions: false });
      await w.start({ deliveryId: 'second' });
      const texts = [
        ...w.api.checkRuns.flatMap((c) => [
          String((c['output'] as { title: string }).title),
          String((c['output'] as { summary: string }).summary),
        ]),
        ...w.api.comments.map((c) => c.body.replace(/<!--.*?-->/g, '')),
      ];
      for (const text of texts) expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    } finally {
      await w.stop();
    }
  });
});
