// WP 1-38: the feedback API on findings, through the real app and database (ai-pipeline.md §15).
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

/** One finding in a session, made the way a published review makes one. */
async function seedFinding(s: Setup): Promise<string> {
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
  const session = await scope
    .insertInto('pr_sessions', {
      installation_id: installation.id,
      repository_id: repository.id,
      pr_number: 7,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const reviewer = await scope
    .insertInto('reviewers', { slug: 'c', name: 'C', role: 'correctness' })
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
      session_id: session.id,
      generation: 0,
      trigger: 'label',
      status: 'completed',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return (
    await scope
      .insertInto('session_findings', {
        session_id: session.id,
        turn_id: turn.id,
        reviewer_version_id: version.id,
        fingerprint: 'fp-1',
        category: 'correctness',
        severity: 'high',
        file: 'a.ts',
        line: 1,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
}

describe.runIf(runtime)('the feedback API (WP 1-38)', () => {
  let s: Setup;
  let finding: string;
  beforeAll(async () => {
    container = await startPostgres();
    s = await setupAt(await migratedDatabase('wp138_http'));
    finding = await seedFinding(s);
  }, 180_000);
  afterAll(async () => {
    if (s) await teardown(s);
    await container?.stop();
  });

  const path = (id = finding) => `/api/v1/findings/${id}/feedback`;
  const feedbackRows = () =>
    rows<{ verdict: string; reason: string | null }>(
      s.url,
      'select verdict, reason from finding_feedback order by created_at',
    );
  const audits = () =>
    rows<{ action: string; after: Record<string, unknown> }>(
      s.url,
      "select action, after from audit_events where action like 'finding.feedback' or (action = 'provider.refused' and after->>'action' = 'finding.feedback') order by at, id",
    );

  it('refuses a request with no session, and a signed-in user who is not the owner (audited)', async () => {
    const bare = await s.booted.main(path());
    expect(bare.status).toBe(401);
    const read = await s.stranger.get(path());
    expect(read.status).toBe(403);
    const write = await s.stranger.post(path(), { verdict: 'wrong' });
    expect(write.status).toBe(403);
    expect((write.json() as { code: string }).code).toBe('not_owner');
    expect(await feedbackRows()).toEqual([]);
    expect((await audits()).map((a) => [a.action, a.after])).toEqual([
      ['provider.refused', { action: 'finding.feedback', code: 'not_owner' }],
    ]);
  });

  it('needs the exact Origin and the CSRF token', async () => {
    const noToken = await s.owner.post(path(), { verdict: 'wrong' }, { csrf: 'none' });
    expect(noToken.status).toBe(403);
    expect((noToken.json() as { code: string }).code).toBe('csrf_failed');
    const cross = await s.owner.post(
      path(),
      { verdict: 'wrong' },
      { origin: 'https://evil.example' },
    );
    expect(cross.status).toBe(403);
    expect(await feedbackRows()).toEqual([]);
  });

  it('refuses a verdict it does not know, a reason that is too long, and a finding that is not one', async () => {
    const unknown = await s.owner.post(path(), { verdict: 'resolved' });
    expect(unknown.status).toBe(400);
    expect((unknown.json() as { code: string }).code).toBe('invalid_request');
    expect((await s.owner.post(path(), { verdict: 'wrong', reason: 'x'.repeat(501) })).status).toBe(
      400,
    );
    const missing = await s.owner.post(path('00000000-0000-7000-8000-000000000000'), {
      verdict: 'wrong',
    });
    expect(missing.status).toBe(404);
    expect((missing.json() as { code: string }).code).toBe('finding_not_found');
    expect(
      (await s.owner.post('/api/v1/findings/not-a-uuid/feedback', { verdict: 'wrong' })).status,
    ).toBe(404);
    expect(await feedbackRows()).toEqual([]);
  });

  it('EXIT: records a verdict, replaces it, ignores a repeat, and shows them (audited)', async () => {
    const first = await s.owner.post(path(), { verdict: 'wrong', reason: 'the caller checks it' });
    expect(first.status).toBe(201);
    expect(first.json()).toMatchObject({
      changed: true,
      feedback: {
        finding_id: finding,
        verdict: 'wrong',
        reason: 'the caller checks it',
        source: 'button',
      },
    });
    const repeat = await s.owner.post(path(), { verdict: 'wrong', reason: 'the caller checks it' });
    expect(repeat.status).toBe(200);
    expect((repeat.json() as { changed: boolean }).changed).toBe(false);
    const changed = await s.owner.post(path(), { verdict: 'helpful' });
    expect(changed.status).toBe(201);
    expect(await feedbackRows()).toEqual([{ verdict: 'helpful', reason: null }]);
    const listed = (await s.owner.get(path())).json() as {
      feedback: { verdict: string; login: string | null }[];
    };
    expect(listed.feedback.map((f) => f.verdict)).toEqual(['helpful']);
    expect(listed.feedback[0]?.login).toBeTruthy();
    const feedbackAudits = (await audits()).filter((a) => a.action === 'finding.feedback');
    expect(feedbackAudits.map((a) => a.after)).toEqual([
      { verdict: 'wrong', reason: 'the caller checks it' },
      { verdict: 'helpful', reason: null },
    ]);
  });
});
