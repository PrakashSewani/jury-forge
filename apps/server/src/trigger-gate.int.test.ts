// WP 1-26 exit: the abuse corpus, end to end from GitHub's payloads through the intent mapper, the
// host's permission answer, and the rules to the audit trail: a non-collaborator, a bot, Jury Forge
// itself, and a stranger on a fork start no turn. PostgreSQL 17 and the fake GitHub API.
import { ForgeError } from '@jury-forge/contracts';
import { intentOf, MAX_AGENT_REPLIES_PER_THREAD, type WebhookIntent } from '@jury-forge/domain';
import { createGithubForge, createInstallationTokens } from '@jury-forge/forge';
import {
  type ClaimedDelivery,
  createStore,
  instanceOrgId,
  migrate,
  type Store,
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
import { type Admitted, evaluateReply, triggerListener } from './trigger-gate.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;
let databases = 0;
const SELF = { appId: 9001, slug: 'jury-forge-test', botUserId: 424242 };

interface World {
  store: Store;
  orgId: string;
  api: FakeGithubApi;
  admitted: Admitted[];
  sessionId: string;
  threadId: string;
  run: (event: string, payload: unknown) => Promise<void>;
  deps: Parameters<typeof evaluateReply>[0];
  stop: () => Promise<void>;
}

const delivery = (event: string): ClaimedDelivery => ({
  id: '00000000-0000-7000-8000-000000000001',
  deliveryId: `d-${event}`,
  event,
  action: null,
  installationId: null,
  receivedAt: new Date(),
  payload: null,
});

async function world(over: { noApp?: boolean } = {}): Promise<World> {
  const name = `wp126gate_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 8 });
  const orgId = await instanceOrgId(store);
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
  const session = await scope
    .insertInto('pr_sessions', {
      installation_id: installation.id,
      repository_id: repository.id,
      pr_number: 7,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const thread = await scope
    .insertInto('session_threads', {
      session_id: session.id,
      github_thread_id: 'PRRT_1',
      created_by: 'agent',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const api = await startFakeGithubApi('acme', 'orders');
  for (const [login, role] of Object.entries({
    writer: 'write',
    maint: 'maintain',
    boss: 'admin',
    triager: 'triage',
    reader: 'read',
  })) {
    api.roles.set(login, role);
  }
  const tokens = createInstallationTokens({ jwt: async () => 'jwt', fetch, apiBase: api.url });
  const forge = createGithubForge({ fetch, tokens, apiBase: api.url });
  const admitted: Admitted[] = [];
  const deps = {
    store,
    forgeFor: async () => (over.noApp === true ? null : forge),
    selfIdentity: async () => (over.noApp === true ? null : SELF),
    onAdmitted: async (a: Admitted) => void admitted.push(a),
  };
  const listener = triggerListener(deps, async () => orgId);
  return {
    store,
    orgId,
    api,
    admitted,
    sessionId: session.id,
    threadId: thread.id,
    deps,
    run: (event, payload) => listener(intentOf(event, payload), delivery(event)),
    stop: async () => {
      await api.stop();
      await store.destroy();
    },
  };
}

const refusals = (w: World) =>
  w.store
    .forOrg(w.orgId)
    .selectFrom('audit_events')
    .select(['action', 'after'])
    .where('action', '=', 'trigger.refused')
    .execute();

const label = (sender: Record<string, unknown>, pr: Record<string, unknown> = {}) =>
  p.pullRequestEvent('labeled', { label: 'jury:pr-review', sender, pr });
const permissionCalls = (w: World) =>
  w.api.requests.filter((r) => r.path.includes('/collaborators/')).length;

describe.runIf(runtime)('the safety core, end to end (WP 1-26)', () => {
  beforeAll(async () => {
    container = await startPostgres();
  }, 120_000);
  afterAll(async () => {
    await container?.stop();
  });

  it('starts a review a writer asked for, on a branch, trusted', async () => {
    const w = await world();
    try {
      await w.run('pull_request', label({ login: 'writer', id: 1, type: 'User' }));
      expect(w.admitted).toHaveLength(1);
      expect(w.admitted[0]).toMatchObject({
        untrusted: false,
        intent: { prNumber: 7, sender: { login: 'writer' } },
      });
      expect(await refusals(w)).toEqual([]);
      // Maintain and admin count; the Check Run's action is the same request.
      await w.run('check_run', {
        ...p.checkRunRequestedAction('review'),
        sender: { login: 'maint', id: 2, type: 'User' },
      });
      await w.run('pull_request', label({ login: 'boss', id: 3, type: 'User' }));
      expect(w.admitted).toHaveLength(3);
    } finally {
      await w.stop();
    }
  });

  it('starts nothing for a non-collaborator, a reader, or a triager, and says so in the audit trail', async () => {
    const w = await world();
    try {
      for (const login of ['stranger', 'reader', 'triager']) {
        await w.run('pull_request', label({ login, id: 9, type: 'User' }));
      }
      expect(w.admitted).toEqual([]);
      const rows = await refusals(w);
      expect(rows).toHaveLength(3);
      for (const row of rows)
        expect(row.after).toMatchObject({ reason: 'no_write_access', intent: 'review_requested' });
      expect(rows.map((r) => (r.after as { actor: string }).actor).sort()).toEqual([
        'reader',
        'stranger',
        'triager',
      ]);
    } finally {
      await w.stop();
    }
  });

  it('starts nothing for a bot or for Jury Forge itself, and does not even ask the host about them', async () => {
    const w = await world();
    try {
      await w.run('pull_request', label({ login: 'dependabot[bot]', id: 5, type: 'Bot' }));
      await w.run(
        'pull_request',
        label({ login: 'jury-forge-test[bot]', id: 424242, type: 'Bot' }),
      );
      await w.run('pull_request', label({ login: 'renamed-bot', id: 424242, type: 'Bot' }));
      expect(w.admitted).toEqual([]);
      expect((await refusals(w)).map((r) => (r.after as { reason: string }).reason)).toEqual([
        'bot',
        'self',
        'self',
      ]);
      expect(permissionCalls(w)).toBe(0);
    } finally {
      await w.stop();
    }
  });

  it('starts nothing for a stranger on a fork, and a writer’s request on a fork runs with its content untrusted', async () => {
    const w = await world();
    try {
      const fork = { head: { sha: 'a'.repeat(40), ref: 'evil', repo: { id: 999, fork: true } } };
      await w.run('pull_request', label({ login: 'stranger', id: 9, type: 'User' }, fork));
      expect(w.admitted).toEqual([]);
      await w.run('pull_request', label({ login: 'writer', id: 1, type: 'User' }, fork));
      expect(w.admitted).toHaveLength(1);
      expect(w.admitted[0]?.untrusted).toBe(true);
    } finally {
      await w.stop();
    }
  });

  it('refuses when the permission cannot be read, and retries when the host is down', async () => {
    const w = await world();
    try {
      w.api.fail({
        match: 'GET /repos/acme/orders/collaborators/writer/permission',
        status: 403,
        times: 1,
      });
      await w.run('pull_request', label({ login: 'writer', id: 1, type: 'User' }));
      expect(w.admitted).toEqual([]);
      expect((await refusals(w))[0]?.after).toMatchObject({ reason: 'permission_unknown' });

      w.api.fail({
        match: 'GET /repos/acme/orders/collaborators/writer/permission',
        status: 503,
        times: 5,
      });
      const outage = await w
        .run('pull_request', label({ login: 'writer', id: 1, type: 'User' }))
        .catch((e: unknown) => e);
      expect(outage).toBeInstanceOf(ForgeError);
      expect(outage).toMatchObject({ code: 'unavailable' });
      // An outage is not a refusal: no row, no start, and the delivery is retried.
      expect(w.admitted).toEqual([]);
      expect(await refusals(w)).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('starts nothing before the GitHub App exists', async () => {
    const w = await world({ noApp: true });
    try {
      await w.run('pull_request', label({ login: 'writer', id: 1, type: 'User' }));
      expect(w.admitted).toEqual([]);
      expect(await refusals(w)).toHaveLength(1);
    } finally {
      await w.stop();
    }
  });

  it('ignores intents that are not review requests', async () => {
    const w = await world();
    try {
      await w.run('pull_request', p.pullRequestEvent('opened'));
      await w.run('issue_comment', p.issueComment());
      expect(w.admitted).toEqual([]);
      expect(permissionCalls(w)).toBe(0);
    } finally {
      await w.stop();
    }
  });

  describe('replies', () => {
    const reply = (w: World, event: string, payload: unknown, addressed = true) => {
      const intent = intentOf(event, payload) as Extract<WebhookIntent, { kind: 'reply' }>;
      return evaluateReply(w.deps, w.orgId, intent, delivery(event), {
        addressed,
        budget: { sessionId: w.sessionId, generation: 0, threadId: w.threadId },
      });
    };
    const comment = (
      association: string,
      sender: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => p.issueComment({ association, sender, ...extra });

    it('lets an insider and the pull request’s own author answer, and no one else', async () => {
      const w = await world();
      try {
        // A comment event does not say whether the pull request is a fork, so its content is untrusted
        // until the session (WP 1-36) says otherwise: unknown is never trusted.
        expect(
          await reply(
            w,
            'issue_comment',
            comment('COLLABORATOR', { login: 'writer', id: 1, type: 'User' }),
          ),
        ).toEqual({ action: 'start', untrusted: true });
        // The author of the pull request, whatever their association.
        const own = comment(
          'FIRST_TIME_CONTRIBUTOR',
          { login: 'newbie', id: 2, type: 'User' },
          { prAuthor: 'newbie' },
        );
        expect(await reply(w, 'issue_comment', own)).toMatchObject({ action: 'start' });
        for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER']) {
          expect(
            await reply(
              w,
              'issue_comment',
              comment(association, { login: 'stranger', id: 3, type: 'User' }),
            ),
          ).toEqual({ action: 'skip', reason: 'not_collaborator' });
        }
        expect(await refusals(w)).toHaveLength(3);
      } finally {
        await w.stop();
      }
    });

    it('starts nothing for a bot, for Jury Forge’s own comment, or for a comment made through an App', async () => {
      const w = await world();
      try {
        expect(
          await reply(
            w,
            'issue_comment',
            comment('NONE', { login: 'dependabot[bot]', id: 5, type: 'Bot' }),
          ),
        ).toEqual({ action: 'skip', reason: 'bot' });
        expect(
          await reply(
            w,
            'issue_comment',
            comment(
              'COLLABORATOR',
              { login: 'jury-forge-test[bot]', id: 424242, type: 'Bot' },
              { viaApp: 9001 },
            ),
          ),
        ).toEqual({ action: 'skip', reason: 'self' });
        // A human’s comment posted through another App (a relay or a bridge) is not a human’s turn.
        expect(
          await reply(
            w,
            'issue_comment',
            comment('COLLABORATOR', { login: 'writer', id: 1, type: 'User' }, { viaApp: 555 }),
          ),
        ).toEqual({ action: 'skip', reason: 'app_comment' });
      } finally {
        await w.stop();
      }
    });

    it('does not record a refusal for a comment that was never meant for Jury Forge', async () => {
      const w = await world();
      try {
        expect(
          await reply(
            w,
            'issue_comment',
            comment('NONE', { login: 'stranger', id: 3, type: 'User' }),
            false,
          ),
        ).toEqual({ action: 'skip', reason: 'not_addressed' });
        expect(await refusals(w)).toEqual([]);
      } finally {
        await w.stop();
      }
    });

    it('stops at the thread budget and says it once', async () => {
      const w = await world();
      try {
        for (let i = 0; i < MAX_AGENT_REPLIES_PER_THREAD; i += 1) {
          await w.store
            .forOrg(w.orgId)
            .insertInto('session_messages', {
              session_id: w.sessionId,
              thread_id: w.threadId,
              role: 'agent',
              github_comment_id: String(100 + i),
            })
            .execute();
        }
        const verdict = await reply(
          w,
          'issue_comment',
          comment('COLLABORATOR', { login: 'writer', id: 1, type: 'User' }),
        );
        expect(verdict).toEqual({ action: 'stop', limit: 'thread', postHandOff: true });
        expect((await refusals(w))[0]?.after).toMatchObject({ reason: 'budget_thread' });
      } finally {
        await w.stop();
      }
    });
  });
});
