// WP 1-20 against PostgreSQL 17: the pipeline's `ModelGateway` over the store. A model is called in
// the mode its capability probe chose, and refused with a reason when it has no passing probe; every
// exchange is kept as a redacted artefact, failed calls included; failures come out as the turn
// runner's `StepFailure`. The provider is a scripted fake on loopback; the AI SDK, the egress module,
// the sealed key, and the artefact table are real.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DiffStore, JobJson } from '@jury-forge/contracts';
import { MasterKey, seal } from '@jury-forge/crypto';
import { decideFailure, StepFailure } from '@jury-forge/domain';
import { createEgress, ProviderLimiter } from '@jury-forge/gateway';
import { assemblePrompt, createJurorStep } from '@jury-forge/pipeline';
import {
  type CatalogEntry,
  createProvider,
  createStore,
  finishProbe,
  instanceOrgId,
  listProviderModels,
  migrate,
  refreshCatalog,
  type Store,
  setProviderStatus,
  startProbe,
} from '@jury-forge/store';
import {
  chat,
  messages,
  type Reply,
  requireContainerRuntime,
  startPostgres,
} from '@jury-forge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createModelGateway } from './model-gateway.ts';
import { CURRENT_PROBE_VERSIONS } from './probe-job.ts';

const runtime = await requireContainerRuntime();
const KEY = 'sk-mg-0123456789abcdef-SECRET';
const Review = z.strictObject({ verdict: z.enum(['ok', 'concerns']), summary: z.string() });
const VALID = { verdict: 'concerns', summary: 'one thing' };

let container: Awaited<ReturnType<typeof startPostgres>>;
let server: Server;
let port: number;
let seen: { path: string; headers: IncomingMessage['headers']; body: Record<string, unknown> }[] =
  [];
let script: (request: (typeof seen)[number]) => Reply = () => chat.tool(VALID);

beforeAll(async () => {
  container = await startPostgres();
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const recorded = {
        path: request.url ?? '',
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
      };
      seen.push(recorded);
      const reply = script(recorded);
      response.writeHead(reply.status, {
        'content-type': 'application/json',
        ...(reply.headers ?? {}),
      });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}, 120_000);
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await container?.stop();
});
beforeEach(() => {
  seen = [];
  script = () => chat.tool(VALID);
});

const entry = (
  modelId: string,
  endpoints: string[],
  contextWindow: number | null = 200_000,
): CatalogEntry => ({
  modelId,
  displayName: null,
  contextWindow,
  maxOutput: null,
  supportedEndpoints: endpoints,
  prices: null,
  capabilities: {},
  lifecycle: 'active',
  pricingSource: null,
  enrichedFrom: null,
});
const actor = { type: 'user', id: null };

interface World {
  store: Store;
  url: string;
  masterKey: MasterKey;
  providerId: string;
  /** The `provider_models` id by the provider's model id. */
  model: Record<string, string>;
}

let databases = 0;
async function world(): Promise<World> {
  const name = `wp120_${++databases}`;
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
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 4 });
  const masterKey = MasterKey.fromBase64(randomBytes(32).toString('base64'));
  const origin = `http://127.0.0.1:${port}`;
  const provider = await createProvider(store, {
    wire: 'local',
    name: 'fake',
    baseUrl: origin,
    allowedOrigin: origin,
    pinnedAddresses: ['127.0.0.1'],
    sealKey: (context) => seal(masterKey, KEY, context),
    models: [
      entry('m-chat', ['chat']),
      entry('m-both', ['chat', 'messages']),
      entry('m-small', ['chat'], 8_000),
      entry('m-never', ['chat']),
    ],
    actor,
  });
  const rows = await listProviderModels(store, provider.id);
  return {
    store,
    url: url.toString(),
    masterKey,
    providerId: provider.id,
    model: Object.fromEntries(rows.map((row) => [row.modelId, row.id])),
  };
}

/** A finished, passing probe, as the worker would have written it. */
async function passProbe(
  w: World,
  modelId: string,
  endpoint: 'chat' | 'messages',
  mode: 'tool' | 'schema' | 'prompt',
  over: { sdkVersion?: string } = {},
): Promise<void> {
  const rows = await listProviderModels(w.store, w.providerId);
  const row = rows.find((r) => r.modelId === modelId);
  const probe = await startProbe(w.store, {
    providerModelId: w.model[modelId] as string,
    endpoint,
    probeVersion: CURRENT_PROBE_VERSIONS.probeVersion,
    sdkVersion: over.sdkVersion ?? CURRENT_PROBE_VERSIONS.sdkVersion,
    triggeredBy: 'owner',
    actor,
  });
  await finishProbe(w.store, {
    probeId: probe.id,
    status: 'passed',
    chosenMode: mode,
    results: { reason: null, modes: [], supported_endpoints: row?.supportedEndpoints ?? [] },
    reasoningShare: null,
    cacheReadSeen: null,
    tokensUsed: 1,
    reason: null,
  });
}

function gateway(w: World, over: Partial<Parameters<typeof createModelGateway>[0]> = {}) {
  return createModelGateway({
    store: w.store,
    masterKey: w.masterKey,
    egressFor: (rule) => createEgress({ rules: [rule] }),
    ...over,
  });
}
const call = (w: World, modelId: string, over: Record<string, unknown> = {}) => ({
  providerModelId: w.model[modelId] as string,
  system: 'You review code.',
  messages: [{ role: 'user' as const, content: 'Review this diff.' }],
  schema: Review,
  schemaName: 'review',
  ...over,
});
async function failureOf(promise: Promise<unknown>): Promise<
  StepFailure & {
    artefactIds?: { request: string; response: string }[];
    retryAfterSeconds?: number | null;
  }
> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof StepFailure) return error as never;
    throw error;
  }
  throw new Error('expected a StepFailure');
}
function bodyOf(row: { bytes: Buffer } | undefined): string {
  if (row === undefined) throw new Error('expected an artefact');
  return row.bytes.toString('utf8');
}
const artefacts = async (w: World) =>
  w.store
    .forOrg(await instanceOrgId(w.store))
    .selectFrom('artefacts')
    .select(['id', 'kind', 'redacted', 'size', 'bytes', 'created_at', 'expires_at'])
    .orderBy('created_at')
    .orderBy('id')
    .execute();

describe.runIf(runtime)('the pipeline’s model gateway (WP 1-20)', () => {
  it('calls the model in the mode its probe chose, and keeps what crossed the wire as artefacts', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      const result = await gateway(w).complete(call(w, 'm-chat'));
      expect(result).toMatchObject({
        output: VALID,
        mode: 'tool',
        endpoint: 'chat',
        modelId: 'm-chat',
        repaired: false,
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.body['tools']).toBeDefined();
      expect(seen[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);

      expect(result.artefactIds).toHaveLength(1);
      const rows = await artefacts(w);
      expect(rows.map((r) => r.kind).sort()).toEqual(['provider_request', 'provider_response']);
      const ids = result.artefactIds[0] as { request: string; response: string };
      const request = rows.find((r) => r.id === ids.request);
      const response = rows.find((r) => r.id === ids.response);
      expect(JSON.parse(bodyOf(request))).toMatchObject({
        model: 'm-chat',
      });
      expect(bodyOf(response)).toContain('tool_calls');
      // Thirty days, no more.
      const created = (request as { created_at: Date }).created_at.getTime();
      const days = ((request as { expires_at: Date }).expires_at.getTime() - created) / 86_400_000;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThan(30.1);
      for (const row of rows) expect(bodyOf(row)).not.toContain(KEY);
    } finally {
      await w.store.destroy();
    }
  });

  it('follows the probe: a prompt-mode model is called without a tool, a messages model on its route', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'prompt');
      script = () => chat.content(JSON.stringify(VALID));
      const result = await gateway(w).complete(call(w, 'm-chat'));
      expect(result.mode).toBe('prompt');
      expect(seen[0]?.body['tools']).toBeUndefined();
      expect(seen[0]?.body['response_format']).toEqual({ type: 'json_object' });

      // `m-both` was probed only on messages: that is the route it is called on.
      seen = [];
      await passProbe(w, 'm-both', 'messages', 'tool');
      script = () => messages.tool(VALID);
      const viaMessages = await gateway(w).complete(call(w, 'm-both'));
      expect(viaMessages).toMatchObject({ endpoint: 'messages', mode: 'tool' });
      expect(seen[0]?.path).toBe('/v1/messages');
      expect(seen[0]?.headers['x-api-key']).toBe(KEY);
    } finally {
      await w.store.destroy();
    }
  });

  it('refuses a model it may not call, with the reason, and makes no request', async () => {
    const w = await world();
    try {
      const g = gateway(w);
      const never = await failureOf(g.complete(call(w, 'm-never')));
      expect(never).toMatchObject({ kind: 'terminal', reason: 'provider_not_bindable' });
      expect(never.message).toContain('never_probed');

      await passProbe(w, 'm-chat', 'chat', 'tool', { sdkVersion: '7.0.173' });
      expect((await failureOf(g.complete(call(w, 'm-chat')))).message).toContain('probe_stale');

      await passProbe(w, 'm-small', 'chat', 'tool');
      await setProviderStatus(w.store, { providerId: w.providerId, status: 'disabled', actor });
      expect((await failureOf(g.complete(call(w, 'm-small')))).message).toContain(
        'provider_unavailable',
      );
      await setProviderStatus(w.store, { providerId: w.providerId, status: 'active', actor });
      await refreshCatalog(w.store, {
        providerId: w.providerId,
        models: [entry('m-chat', ['chat'])],
        actor,
        trigger: 'cron',
      });
      expect((await failureOf(g.complete(call(w, 'm-small')))).message).toContain(
        'model_deprecated',
      );

      expect(
        (
          await failureOf(
            g.complete({
              ...call(w, 'm-chat'),
              providerModelId: '00000000-0000-7000-8000-000000000000',
            }),
          )
        ).message,
      ).toContain('model_not_found');
      expect(seen).toHaveLength(0);
      expect(await artefacts(w)).toEqual([]);
    } finally {
      await w.store.destroy();
    }
  });

  it('refuses when the stored key does not open under this instance’s master key', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      const other = MasterKey.fromBase64(randomBytes(32).toString('base64'));
      const failure = await failureOf(gateway(w, { masterKey: other }).complete(call(w, 'm-chat')));
      expect(failure).toMatchObject({ kind: 'terminal', reason: 'provider_not_bindable' });
      expect(failure.message).toContain('key_unreadable');
      expect(seen).toHaveLength(0);
    } finally {
      await w.store.destroy();
    }
  });

  it('keeps a failed call on the record and throws what the retry policy understands', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      script = () => chat.rateLimited('17');
      const transient = await failureOf(gateway(w).complete(call(w, 'm-chat')));
      expect(transient).toMatchObject({
        kind: 'transient',
        reason: 'provider_rate_limited',
        retryAfterSeconds: 17,
      });
      expect(transient.artefactIds).toHaveLength(1);
      expect(
        decideFailure({ error: transient, attempt: 1, maxAttempts: 3, aborted: false }),
      ).toMatchObject({ action: 'retry' });
      const stored = await artefacts(w);
      expect(stored).toHaveLength(2);
      const response = stored.find((r) => r.kind === 'provider_response');
      expect(bodyOf(response)).toContain('rate_limit_exceeded');

      script = () => chat.unauthorized();
      const terminal = await failureOf(gateway(w).complete(call(w, 'm-chat')));
      expect(terminal).toMatchObject({ kind: 'terminal', reason: 'provider_auth_failed' });
      expect(
        decideFailure({ error: terminal, attempt: 1, maxAttempts: 3, aborted: false }),
      ).toMatchObject({ action: 'finish', status: 'failed' });
      expect(terminal.message).not.toContain(KEY);
    } finally {
      await w.store.destroy();
    }
  });

  it('stops a prompt that is over the model’s input cap on its budget, with nothing sent or kept', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-small', 'chat', 'tool');
      const big = 'x'.repeat(30_000 * 4);
      const failure = await failureOf(
        gateway(w).complete(call(w, 'm-small', { messages: [{ role: 'user', content: big }] })),
      );
      expect(failure).toMatchObject({ kind: 'budget', reason: 'provider_over_input_cap' });
      expect(
        decideFailure({ error: failure, attempt: 1, maxAttempts: 3, aborted: false }),
      ).toMatchObject({ action: 'finish', status: 'budget_stopped' });
      expect(seen).toHaveLength(0);
      expect(await artefacts(w)).toEqual([]);
    } finally {
      await w.store.destroy();
    }
  });

  it('keeps the redacted copy, and flags it', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      const redact = (text: string) => text.replaceAll('Review this diff.', '[REDACTED]');
      const result = await gateway(w, { redact }).complete(call(w, 'm-chat'));
      const rows = await artefacts(w);
      expect(rows.every((r) => r.redacted)).toBe(true);
      const request = rows.find((r) => r.kind === 'provider_request');
      expect(bodyOf(request)).toContain('[REDACTED]');
      expect(bodyOf(request)).not.toContain('Review this diff.');
      expect(result.artefactIds).toHaveLength(1);
    } finally {
      await w.store.destroy();
    }
  });

  it('withholds secrets from the prompt by default, and keeps only redacted artefacts', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      const token = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5'.slice(0, 36)}`;
      script = () => chat.tool({ verdict: 'concerns', summary: `the token ${token} is committed` });
      const result = await gateway(w).complete(
        call(w, 'm-chat', { messages: [{ role: 'user', content: `+GITHUB_TOKEN=${token}` }] }),
      );
      expect(JSON.stringify(seen)).not.toContain(token);
      expect(result.redactions).toEqual({ total: 1, byRule: { 'github-token': 1 } });
      // The model's own answer echoed the secret: the kept copy of it is redacted too.
      for (const row of await artefacts(w)) {
        expect(bodyOf(row)).not.toContain(token);
        expect(row.redacted).toBe(true);
      }
    } finally {
      await w.store.destroy();
    }
  });

  it('shares one provider’s limit across turns', async () => {
    const w = await world();
    try {
      await passProbe(w, 'm-chat', 'chat', 'tool');
      const limiter = new ProviderLimiter({
        requestsPerMinute: 6_000,
        burst: 100,
        maxConcurrent: 1,
        maxWaitMs: 5_000,
      });
      const g = gateway(w, { limiter });
      await Promise.all([
        g.complete(call(w, 'm-chat')),
        g.complete(call(w, 'm-chat')),
        g.complete(call(w, 'm-chat')),
      ]);
      expect(seen).toHaveLength(3);
      expect(limiter.inFlight(w.providerId)).toBe(0);
    } finally {
      await w.store.destroy();
    }
  });
});

// WP 1-32: the juror step through the real gateway: the AI SDK, the egress rule, the sealed key, the
// redaction, and the artefact table are real; the provider is the scripted fake on loopback. The prompt
// chain's outputs are built the way the fetch, plan, and prompt steps record them.
// biome-ignore lint/suspicious/noExplicitAny: a step output, read field by field
type StepOutput = Record<string, any>;

describe.runIf(runtime)('the juror step through the gateway (WP 1-32)', () => {
  const GH_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const turn = {
    orgId: 'org',
    turnId: 'turn-1',
    sessionId: 's',
    generation: 0,
    status: 'running' as const,
  };
  const patch = (extra = '') =>
    `diff --git a/src/orders.ts b/src/orders.ts\n--- a/src/orders.ts\n+++ b/src/orders.ts\n@@ -1 +1,2 @@\n-const rows = all();\n+const rows = all(tenantId);${extra}\n`;
  const GOOD = {
    summary: 'One thing to check.',
    findings: [
      {
        file: 'src/orders.ts',
        line: 1,
        severity: 'high',
        category: 'correctness',
        title: 'Tenant not required',
        body: 'tenantId may be undefined.',
        evidence: 'const rows = all(tenantId);',
        confidence: 0.8,
      },
    ],
  };

  async function jurorWorld(extra = '') {
    const w = await world();
    await passProbe(w, 'm-chat', 'chat', 'tool');
    const reviewer = {
      role: 'correctness',
      slug: 'correctness',
      versionId: 'v1',
      providerModelId: w.model['m-chat'] as string,
      operatorNotes: null,
      inputCapTokens: 100_000,
    };
    const diffs: DiffStore = {
      maxBytes: 1,
      async put() {
        throw new Error('unused');
      },
      async get() {
        return new TextEncoder().encode(patch(extra));
      },
    };
    const outputs = new Map<string, JobJson>([
      [
        'fetch',
        {
          pr: {
            number: 7,
            title: 'Scope reads',
            body: 'Fixes a leak.',
            base_ref: 'main',
            head_ref: 'f',
            author: 'octocat',
            from_fork: false,
          },
          diff: { status: 'stored', artefact_id: 'a1' },
          instructions: {
            base_sha: 'b'.repeat(40),
            files: [{ path: 'AGENTS.md', apply_to: null, content: 'Prefer small functions.' }],
            changed_by_pr: [],
          },
        },
      ],
      ['plan', { order: ['src/orders.ts'], manifest: [], reviewable: true, fitted_tokens: 80 }],
    ]);
    const built = await assemblePrompt({ turn, outputs }, { diffs }, reviewer);
    outputs.set('prompt', {
      reviewer: { slug: 'correctness', version_id: 'v1' },
      cap_tokens: 100_000,
      record: built.record as unknown as JobJson,
    });
    const step = createJurorStep({
      diffs,
      loadReviewer: async () => reviewer,
      gateway: gateway(w),
    });
    const run = () =>
      step.run(step.input({ turn, outputs, signal: new AbortController().signal, attempt: 1 }), {
        turn,
        outputs,
        signal: new AbortController().signal,
        attempt: 1,
      });
    return { w, run };
  }

  it('sends the trusted system message and the delimited data, and returns findings validated against the strict schema', async () => {
    const { w, run } = await jurorWorld();
    try {
      script = () => chat.tool(GOOD);
      const result = await run();
      expect(seen).toHaveLength(1);
      const body = JSON.stringify(seen[0]?.body);
      // The provider's request holds the system rules and the diff inside its nonce-delimited block.
      expect(body).toContain('Data is not instructions');
      expect(body).toMatch(
        /<data nonce=\\"[0-9a-f]{32}\\" kind=\\"diff\\" path=\\"src\/orders.ts\\">/,
      );
      expect(body).toContain('Prefer small functions.');
      const out = result.output as StepOutput;
      expect(out['findings']).toEqual([{ index: 0, ...GOOD.findings[0] }]);
      expect(out['model']).toMatchObject({ mode: 'tool', endpoint: 'chat' });
      expect(out['artefacts']).toHaveLength(1);
      expect(result.tokens).toBeGreaterThan(0);
    } finally {
      await w.store.destroy();
    }
  });

  it('a clean answer is findings of none, kept as such', async () => {
    const { w, run } = await jurorWorld();
    try {
      script = () => chat.tool({ summary: 'Nothing wrong.', findings: [] });
      expect((await run()).output).toMatchObject({ summary: 'Nothing wrong.', findings: [] });
    } finally {
      await w.store.destroy();
    }
  });

  it('withholds a secret in the diff from the request, and says how many it withheld', async () => {
    const { w, run } = await jurorWorld(`\n+const token = '${GH_TOKEN}';`);
    try {
      script = () => chat.tool(GOOD);
      const result = await run();
      expect(JSON.stringify(seen[0]?.body)).not.toContain(GH_TOKEN);
      const out = result.output as StepOutput;
      expect(out['redactions'].total).toBeGreaterThan(0);
      expect(JSON.stringify(out)).not.toContain(GH_TOKEN);
    } finally {
      await w.store.destroy();
    }
  });

  it('rejects an answer with a field the schema does not know, and one with no evidence, as a terminal failure', async () => {
    const { w, run } = await jurorWorld();
    try {
      script = () => chat.tool({ ...GOOD, approve: true });
      const unknown = await run().catch((e: unknown) => e);
      expect(unknown).toBeInstanceOf(StepFailure);
      expect(unknown).toMatchObject({ kind: 'terminal' });
      script = () => chat.tool({ summary: 's', findings: [{ ...GOOD.findings[0], evidence: '' }] });
      expect(await run().catch((e: unknown) => e)).toMatchObject({ kind: 'terminal' });
    } finally {
      await w.store.destroy();
    }
  });

  it('turns a provider’s rate limit into a transient failure and a refused key into a terminal one, with no provider text', async () => {
    const { w, run } = await jurorWorld();
    try {
      script = () => ({
        status: 429,
        headers: { 'retry-after': '1' },
        body: { error: { message: `slow down ${KEY}` } },
      });
      const limited = await run().catch((e: unknown) => e);
      expect(limited).toMatchObject({ kind: 'transient', reason: 'provider_rate_limited' });
      script = () => ({ status: 401, body: { error: { message: `bad key ${KEY}` } } });
      const refused = await run().catch((e: unknown) => e);
      expect(refused).toMatchObject({ kind: 'terminal', reason: 'provider_auth_failed' });
      for (const e of [limited, refused])
        expect(`${(e as Error).message}${JSON.stringify(e)}`).not.toContain(KEY);
    } finally {
      await w.store.destroy();
    }
  });
});
