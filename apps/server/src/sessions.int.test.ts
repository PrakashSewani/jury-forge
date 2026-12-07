// WP 1-42: the sessions API, through the real app and database (v1-ui: the inbox and the session detail).
import { instanceOrgId, migrate } from '@jury-forge/store';
import { requireContainerRuntime, startPostgres } from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Setup, setup as setupAt, teardown } from './provider.fixture.ts';

const runtime = await requireContainerRuntime();
let container: Awaited<ReturnType<typeof startPostgres>>;

async function migratedDatabase(name: string): Promise<string> {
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
  return url.toString();
}

/** Two sessions, one with a finished review: a turn, steps, a coverage manifest, findings, a verdict, and a reply. */
async function seed(s: Setup): Promise<{ first: string; second: string; finding: string }> {
  const orgId = await instanceOrgId(s.store);
  const scope = s.store.forOrg(orgId);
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
      external_id: '10',
      full_name: 'acme/orders',
      private: true,
      default_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const session = async (pr: number, at: Date) =>
    (
      await scope
        .insertInto('pr_sessions', {
          installation_id: installation.id,
          repository_id: repository.id,
          pr_number: pr,
          last_turn_at: at,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const first = await session(7, new Date());
  const second = await session(8, new Date(Date.now() - 3_600_000));
  const reviewer = await scope
    .insertInto('reviewers', { slug: 'c', name: 'Correctness', role: 'correctness' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const version = await scope
    .insertInto('reviewer_versions', {
      reviewer_id: reviewer.id,
      version: 1,
      prompt_hash: 'h',
      model_role: 'reasoning',
      content_hash: 'c',
      activated_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const turn = await scope
    .insertInto('session_turns', {
      session_id: first,
      generation: 0,
      trigger: 'label',
      status: 'completed',
      actor_login: 'writer',
      tokens: 900,
      cost_micros: 1500,
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  await scope
    .insertInto('turn_steps', {
      turn_id: turn.id,
      step: 'juror',
      input_hash: 'h',
      tokens: 900,
      ms: 3000,
    } as never)
    .execute();
  await scope
    .insertInto('coverage_manifests', {
      turn_id: turn.id,
      files: JSON.stringify([{ path: 'src/a.ts', state: 'reviewed', reason: null }]),
    } as never)
    .execute();
  const finding = await scope
    .insertInto('session_findings', {
      session_id: first,
      turn_id: turn.id,
      reviewer_version_id: version.id,
      fingerprint: 'fp',
      category: 'correctness',
      severity: 'high',
      file: 'src/a.ts',
      line: 3,
      evidence: JSON.stringify({ text: 'const x = 1;', title: '<b>Title</b>', body: 'Body' }),
      external_id: 555,
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  const message = await scope
    .insertInto('session_messages', {
      session_id: first,
      role: 'user',
      author_login: 'maintainer',
      github_comment_id: 9001,
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  await scope
    .insertInto('message_versions', {
      session_message_id: message.id,
      body_hash: 'h',
      body: 'Is that right?',
    } as never)
    .execute();
  return { first, second, finding: finding.id };
}

/** The parts of a session's answer these tests read. */
interface DetailBody {
  session: Record<string, unknown>;
  turns: { steps: unknown; coverage: unknown }[];
  findings: { title: string; feedback: { verdict: string }[] }[];
  messages: Record<string, unknown>[];
}

describe.runIf(runtime)('the sessions API (WP 1-42)', () => {
  let s: Setup;
  let ids: { first: string; second: string; finding: string };
  beforeAll(async () => {
    container = await startPostgres();
    s = await setupAt(await migratedDatabase('wp142_http'));
    ids = await seed(s);
  }, 180_000);
  afterAll(async () => {
    if (s) await teardown(s);
    await container?.stop();
  });

  it('refuses a request with no session and one from a signed-in user who is not the owner', async () => {
    expect((await s.booted.main('/api/v1/sessions')).status).toBe(401);
    expect((await s.stranger.get('/api/v1/sessions')).status).toBe(403);
    expect((await s.booted.main(`/api/v1/sessions/${ids.first}`)).status).toBe(401);
    expect((await s.stranger.get(`/api/v1/sessions/${ids.first}`)).status).toBe(403);
  });

  it('lists the sessions newest activity first, with links to GitHub and the counts a person scans', async () => {
    const res = await s.owner.get('/api/v1/sessions');
    expect(res.status).toBe(200);
    const body = res.json() as { sessions: Record<string, unknown>[]; next_cursor: string | null };
    expect(body.next_cursor).toBeNull();
    expect(body.sessions.map((x) => x['pr_number'])).toEqual([7, 8]);
    expect(body.sessions[0]).toMatchObject({
      id: ids.first,
      repo: 'acme/orders',
      pr_url: 'https://github.com/acme/orders/pull/7',
      state: 'created',
      latest_turn: { status: 'completed', trigger: 'label' },
      findings: { total: 1, standing: 1, critical: 0 },
    });
    expect(body.sessions[1]?.['latest_turn']).toBeNull();
  });

  it('pages with a cursor it gave, and refuses a cursor or a filter it did not', async () => {
    const one = (await s.owner.get('/api/v1/sessions?limit=1')).json() as {
      sessions: { pr_number: number }[];
      next_cursor: string;
    };
    expect(one.sessions.map((x) => x.pr_number)).toEqual([7]);
    const two = (
      await s.owner.get(`/api/v1/sessions?limit=1&cursor=${encodeURIComponent(one.next_cursor)}`)
    ).json() as { sessions: { pr_number: number }[]; next_cursor: string | null };
    expect(two.sessions.map((x) => x.pr_number)).toEqual([8]);
    expect(two.next_cursor).toBeNull();
    for (const bad of [
      'cursor=garbage',
      'limit=0',
      'limit=101',
      'limit=ten',
      'state=nope',
      'repo=a%20b',
      "repo=a/b'--",
    ]) {
      const res = await s.owner.get(`/api/v1/sessions?${bad}`);
      expect(res.status, bad).toBe(400);
      expect((res.json() as { code: string }).code).toBe('invalid_request');
    }
    expect(
      ((await s.owner.get('/api/v1/sessions?state=archived')).json() as { sessions: unknown[] })
        .sessions,
    ).toEqual([]);
    expect(
      ((await s.owner.get('/api/v1/sessions?repo=acme/orders')).json() as { sessions: unknown[] })
        .sessions,
    ).toHaveLength(2);
  });

  it('EXIT: one session whole, with the review, its coverage, its findings and verdicts, and the reply, as data', async () => {
    const res = await s.owner.get(`/api/v1/sessions/${ids.first}`);
    expect(res.status).toBe(200);
    const d = res.json() as DetailBody;
    expect(d.session).toMatchObject({
      repo: 'acme/orders',
      pr_url: 'https://github.com/acme/orders/pull/7',
      generation: 0,
    });
    expect(d.turns[0]).toMatchObject({
      actor_login: 'writer',
      status: 'completed',
      tokens: 900,
      cost_micros: 1500,
    });
    expect(d.turns[0]?.steps).toEqual([{ step: 'juror', ms: 3000, tokens: 900 }]);
    expect(d.turns[0]?.coverage).toEqual([{ path: 'src/a.ts', state: 'reviewed', reason: null }]);
    expect(d.findings[0]).toMatchObject({
      id: ids.finding,
      reviewer: 'Correctness',
      severity: 'high',
      file: 'src/a.ts',
      line: 3,
      evidence: 'const x = 1;',
      comment_url: 'https://github.com/acme/orders/pull/7#discussion_r555',
      feedback: [],
    });
    // A finding's text comes back as it is, for the page to show as text.
    expect(d.findings[0]?.title).toBe('<b>Title</b>');
    expect(d.messages[0]).toMatchObject({
      role: 'user',
      author: 'maintainer',
      body: 'Is that right?',
      comment_url: 'https://github.com/acme/orders/pull/7#discussion_r9001',
    });
    // A verdict shows on the finding.
    expect(
      (
        await s.owner.post(`/api/v1/findings/${ids.finding}/feedback`, {
          verdict: 'wrong',
          reason: 'caller checks',
        })
      ).status,
    ).toBe(201);
    const after = (await s.owner.get(`/api/v1/sessions/${ids.first}`)).json() as DetailBody;
    expect(after.findings[0]?.feedback.map((x) => x.verdict)).toEqual(['wrong']);
  });

  it('says there is no such session for an id that is not one, or that does not exist', async () => {
    for (const id of ['nope', '00000000-0000-7000-8000-000000000000']) {
      const res = await s.owner.get(`/api/v1/sessions/${id}`);
      expect(res.status, id).toBe(404);
      expect((res.json() as { code: string }).code).toBe('session_not_found');
    }
  });
});
