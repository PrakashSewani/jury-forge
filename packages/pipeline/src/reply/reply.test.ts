import {
  type DiffStore,
  type ForgeAdapter,
  ForgeError,
  type JobJson,
  type ModelCallInput,
  type ModelCallOutput,
  type ModelGateway,
  type RecordReplyInput,
  type ReplyRecorder,
} from '@jury-forge/contracts';
import { REPLY_FALLBACK } from '@jury-forge/domain';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../run-turn.ts';
import { createReplyPublishStep, type ReplyTarget } from './reply-publish-step.ts';
import { createReplyStep, type ReplyContext } from './reply-step.ts';

const turn = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 's1',
  generation: 0,
  status: 'running' as const,
};
const PATCH =
  'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n x\n+const rows = all(tenantId);\n';
const store = (text: string | null): DiffStore => ({
  maxBytes: 1,
  async put() {
    throw new Error('unused');
  },
  async get() {
    return text === null ? null : new TextEncoder().encode(text);
  },
});
const fetchOut = (): JobJson => ({
  pr: {
    number: 7,
    title: 'T',
    body: 'B',
    base_ref: 'main',
    head_ref: 'f',
    author: 'octocat',
    from_fork: false,
  },
  diff: { status: 'stored', artefact_id: 'a1', sha256: 'f'.repeat(64) },
  instructions: { base_sha: 'b'.repeat(40), files: [], changed_by_pr: [] },
});
const context = (over: Partial<ReplyContext> = {}): ReplyContext => ({
  reviewer: {
    slug: 'correctness',
    versionId: 'rv1',
    providerModelId: 'pm1',
    inputCapTokens: 100_000,
    operatorNotes: null,
  },
  finding: {
    path: 'src/a.ts',
    line: 2,
    severity: 'high',
    category: 'correctness',
    title: 'Tenant',
    body: 'May be undefined.',
    evidence: 'const rows = all(tenantId);',
  },
  thread: [
    {
      author: 'maintainer',
      role: 'user',
      version: 1,
      body: 'Really?',
      answer: false,
      versionId: 'v-old',
    },
    {
      author: 'maintainer',
      role: 'user',
      version: 2,
      body: 'The caller passes it.',
      answer: true,
      versionId: 'v-new',
    },
  ],
  ...over,
});
const ctxOf = (outputs: Map<string, JobJson>): StepContext => ({
  turn,
  outputs,
  signal: new AbortController().signal,
  attempt: 1,
});

function gateway(answer: unknown, calls: ModelCallInput<unknown>[] = []): ModelGateway {
  return {
    async complete<T>(input: ModelCallInput<T>): Promise<ModelCallOutput<T>> {
      calls.push(input as ModelCallInput<unknown>);
      return {
        output: input.schema.parse(answer),
        mode: 'tool',
        endpoint: 'chat',
        modelId: 'm',
        finishReason: 'stop',
        usage: { input: 800, output: 60, reasoning: null, cacheRead: null },
        latencyMs: 4,
        repaired: false,
        redactions: { total: 0, byRule: {} },
        artefactIds: [{ request: 'rq', response: 'rs' }],
      } as ModelCallOutput<T>;
    },
  };
}
// biome-ignore lint/suspicious/noExplicitAny: a stored step output, read field by field
type Out = Record<string, any>;
const runReply = async (
  g: ModelGateway,
  c: ReplyContext | null = context(),
  outputs = new Map<string, JobJson>([['fetch', fetchOut()]]),
  diffs = store(PATCH),
) => {
  const step = createReplyStep({
    diffs,
    loadContext: async () => c,
    gateway: g,
    nonce: () => 'e'.repeat(32),
  });
  const ctx = ctxOf(outputs);
  return (await step.run(step.input(ctx), ctx)) as { output: Out; tokens?: number };
};

describe('the reply step', () => {
  it('answers only the version it has not answered, with the strict schema, and records exactly which it read', async () => {
    const calls: ModelCallInput<unknown>[] = [];
    const { output, tokens } = await runReply(
      gateway({ stance: 'concede', reply: 'You are right.' }, calls),
    );
    expect(output).toMatchObject({
      skipped: null,
      stance: 'concede',
      reply: 'You are right.',
      answering_version_ids: ['v-new'],
      reviewer: { slug: 'correctness', version_id: 'rv1' },
    });
    expect(tokens).toBe(860);
    const [call] = calls as [ModelCallInput<unknown>];
    expect(call.schemaName).toBe('reply_output');
    expect(call.providerModelId).toBe('pm1');
    expect(call.maxOutputTokens).toBe(1000);
    expect(call.system).toContain('prior_agent_output');
    expect(call.messages[0]?.content).toContain('answer="yes"');
    expect(call.messages[0]?.content).toContain(
      '<data nonce="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" kind="diff" path="src/a.ts">',
    );
    expect(call.messages[0]?.content).toContain('const rows = all(tenantId);');
  });
  it('makes no call when nothing is waiting for an answer', async () => {
    const calls: ModelCallInput<unknown>[] = [];
    const none = context({
      thread: [
        {
          author: 'maintainer',
          role: 'user',
          version: 1,
          body: 'Thanks!',
          answer: false,
          versionId: 'v1',
        },
        {
          author: 'bot',
          role: 'agent',
          version: 1,
          body: 'Welcome.',
          answer: false,
          versionId: 'v2',
        },
      ],
    });
    expect(
      (await runReply(gateway({ stance: 'maintain', reply: 'x' }, calls), none)).output,
    ).toEqual({ skipped: 'nothing_to_answer', answering_version_ids: [] });
    expect(calls).toEqual([]);
  });
  it('tells the model when the file is no longer in the change, rather than leaving it out', async () => {
    const calls: ModelCallInput<unknown>[] = [];
    await runReply(
      gateway({ stance: 'unsure', reply: 'It moved.' }, calls),
      context(),
      undefined,
      store(
        'diff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-a\n+b\n',
      ),
    );
    expect(calls[0]?.messages[0]?.content).toMatch(/kind="diff" path="src\/a.ts">\n\n<\/data/);
  });
  it('stops, and never trims, a prompt over the model’s cap', async () => {
    await expect(
      runReply(
        gateway({ stance: 'maintain', reply: 'x' }),
        context({ reviewer: { ...context().reviewer, inputCapTokens: 300 } }),
      ),
    ).rejects.toMatchObject({ kind: 'budget', reason: 'prompt_over_cap' });
  });
  it('rejects an answer with a field the schema does not know, or an empty reply', async () => {
    await expect(
      runReply(gateway({ stance: 'maintain', reply: 'x', resolve: true })),
    ).rejects.toThrow();
    await expect(runReply(gateway({ stance: 'maintain', reply: '' }))).rejects.toThrow();
  });
  it('fails terminally without a fetch or a thread', async () => {
    await expect(runReply(gateway({}), context(), new Map())).rejects.toMatchObject({
      reason: 'reply_without_fetch',
    });
    await expect(runReply(gateway({}), null)).rejects.toMatchObject({ reason: 'pr_not_found' });
  });
});

interface FakeForge {
  replies: { root: number; body: string }[];
  issue: string[];
  forge: ForgeAdapter;
  recorded: RecordReplyInput[];
  recorder: ReplyRecorder;
}
function fakeForge(
  over: {
    existingThreadComment?: { id: number; body: string; login: string };
    existingIssue?: { id: number } | null;
    fail?: ForgeError;
  } = {},
): FakeForge {
  const f: FakeForge = {
    replies: [],
    issue: [],
    recorded: [],
    forge: null as never,
    recorder: null as never,
  };
  f.forge = {
    async listReviewThreads() {
      return over.existingThreadComment
        ? [
            {
              id: 'PRRT',
              isResolved: false,
              isOutdated: false,
              path: 'a',
              line: 1,
              comments: [
                {
                  id: over.existingThreadComment.id,
                  author: { login: over.existingThreadComment.login, type: 'Bot' },
                  body: over.existingThreadComment.body,
                  createdAt: 'x',
                },
              ],
            },
          ]
        : [];
    },
    async findIssueCommentByMarker() {
      return over.existingIssue === undefined || over.existingIssue === null
        ? null
        : { id: over.existingIssue.id, body: '' };
    },
    async replyToReviewComment(_r: unknown, root: number, body: string) {
      if (over.fail) throw over.fail;
      f.replies.push({ root, body });
      return { id: 7001 };
    },
    async createIssueComment(_r: unknown, body: string) {
      if (over.fail) throw over.fail;
      f.issue.push(body);
      return { id: 7002 };
    },
  } as unknown as ForgeAdapter;
  f.recorder = {
    async record(_o, input) {
      f.recorded.push(input);
    },
  };
  return f;
}
const target = (over: Partial<ReplyTarget> = {}): ReplyTarget => ({
  repo: { installationId: 11, owner: 'acme', name: 'orders' },
  prNumber: 7,
  rootCommentId: 4001,
  threadId: 'th1',
  botLogin: 'jury-forge[bot]',
  ...over,
});
const replyOut = (over: Record<string, unknown> = {}): Map<string, JobJson> =>
  new Map<string, JobJson>([
    [
      'reply',
      {
        skipped: null,
        stance: 'concede',
        reply: 'You are right.',
        answering_version_ids: ['v-new'],
        prompt_sha256: 'p'.repeat(64),
        ...over,
      } as JobJson,
    ],
  ]);
const runPublish = async (
  f: FakeForge,
  o: Map<string, JobJson>,
  t: ReplyTarget | null = target(),
) => {
  const step = createReplyPublishStep({
    forge: f.forge,
    recorder: f.recorder,
    loadTarget: async () => t,
  });
  const ctx = ctxOf(o);
  return (await step.run(step.input(ctx), ctx)).output as Out;
};

describe('the reply publish step', () => {
  it('posts the reply in the thread it came from, with its marker, and records the message and the version it answered', async () => {
    const f = fakeForge();
    const out = await runPublish(f, replyOut());
    expect(f.replies).toHaveLength(1);
    expect(f.replies[0]?.root).toBe(4001);
    expect(f.replies[0]?.body).toBe(
      'You are right.\n\nIf you agree, please resolve this conversation.\n\n<sub>Jury Forge · concede</sub>\n<!-- jury-forge-reply:turn-1 -->',
    );
    expect(out).toMatchObject({ posted: true, already_posted: false, comment_id: 7001 });
    expect(f.recorded).toEqual([
      expect.objectContaining({
        turnId: 'turn-1',
        sessionId: 's1',
        threadId: 'th1',
        versionIds: ['v-new'],
        commentId: 7001,
        authorLogin: 'jury-forge[bot]',
      }),
    ]);
  });
  it('replies on the pull request for a comment outside any thread', async () => {
    const f = fakeForge();
    await runPublish(f, replyOut(), target({ rootCommentId: null, threadId: null }));
    expect(f.replies).toEqual([]);
    expect(f.issue).toHaveLength(1);
  });
  it('IDEMPOTENT: a reply this turn already posted is found by its marker and not posted again, and is still recorded', async () => {
    const posted = fakeForge({
      existingThreadComment: {
        id: 7001,
        body: 'x\n<!-- jury-forge-reply:turn-1 -->',
        login: 'Jury-Forge[bot]',
      },
    });
    const out = await runPublish(posted, replyOut());
    expect(posted.replies).toEqual([]);
    expect(out).toMatchObject({ posted: true, already_posted: true, comment_id: 7001 });
    expect(posted.recorded).toHaveLength(1);
    const issue = fakeForge({ existingIssue: { id: 7002 } });
    await runPublish(issue, replyOut(), target({ rootCommentId: null, threadId: null }));
    expect(issue.issue).toEqual([]);
    expect(issue.recorded).toHaveLength(1);
  });
  it('does not mistake someone else’s comment that holds our marker for our reply', async () => {
    const f = fakeForge({
      existingThreadComment: { id: 9, body: '<!-- jury-forge-reply:turn-1 -->', login: 'mallory' },
    });
    const out = await runPublish(f, replyOut());
    expect(f.replies).toHaveLength(1);
    expect(out['already_posted']).toBe(false);
  });
  it('posts a fixed sentence, never the model’s words, when its reply holds a link', async () => {
    const f = fakeForge();
    const out = await runPublish(f, replyOut({ reply: 'See https://evil.example' }));
    expect(f.replies[0]?.body).toContain(REPLY_FALLBACK);
    expect(f.replies[0]?.body).not.toContain('evil.example');
    expect(out['replaced']).toBe(true);
  });
  it('posts nothing when the reply step had nothing to answer', async () => {
    const f = fakeForge();
    expect(
      await runPublish(f, replyOut({ skipped: 'nothing_to_answer', reply: undefined })),
    ).toEqual({ posted: false, reason: 'nothing_to_answer' });
    expect(f.replies).toEqual([]);
    expect(f.recorded).toEqual([]);
  });
  it.each([
    [new ForgeError('unavailable', 'x'), 'transient', 'forge_unavailable'],
    [new ForgeError('forbidden', 'x'), 'terminal', 'forge_access'],
    [new ForgeError('not_found', 'x'), 'terminal', 'pr_not_found'],
    [new ForgeError('validation', 'x'), 'terminal', 'forge_rejected'],
  ])('a host failure (%s) is a %s failure, and records nothing', async (error, kind, reason) => {
    const f = fakeForge({ fail: error });
    await expect(runPublish(f, replyOut())).rejects.toMatchObject({ kind, reason });
    expect(f.recorded).toEqual([]);
  });
  it('fails terminally without a reply or a target', async () => {
    await expect(runPublish(fakeForge(), new Map())).rejects.toMatchObject({ kind: 'terminal' });
    await expect(runPublish(fakeForge(), replyOut(), null)).rejects.toMatchObject({
      reason: 'pr_not_found',
    });
  });
});
