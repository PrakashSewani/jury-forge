// Runs one fixture through the real steps, in order (fetch, plan, prompt, juror, ground, publish), under the real turn
// runner, with the scripted model as the only fake of judgement. What would be published to the host, and every
// step's recorded output, come back for scoring.

import type {
  ModelCallInput,
  ModelCallOutput,
  ModelGateway,
  PublishRecorder,
  RecordInput,
} from '@jury-forge/contracts';
import {
  createFetchStep,
  createGroundStep,
  createJurorStep,
  createPlanStep,
  createPromptStep,
  createPublishStep,
  runTurn,
  type TurnOutcome,
  type TurnStep,
} from '@jury-forge/pipeline';
import { diffOf, type Fixture } from './fixture.ts';
import { HEAD, MemoryTurnStore, memoryDiffStore, memoryForge, type Published } from './memory.ts';

/** The nonce of every eval request: fixed, so a run is the same every time. */
export const NONCE = 'f'.repeat(32);

const REPO = { installationId: 11, owner: 'acme', name: 'orders' };
const TURN = {
  orgId: 'org',
  turnId: 'turn-1',
  sessionId: 'session-1',
  generation: 0,
  status: 'queued' as const,
};

export interface RunResult {
  fixtureId: string;
  outcome: TurnOutcome;
  /** The prompt the model was given, or null if it was never called. */
  prompt: { system: string; user: string } | null;
  /** What would be posted to the pull request, or null if nothing was. */
  review: Published | null;
  recorded: RecordInput | null;
  /** Each step's recorded output. */
  outputs: Record<string, Record<string, unknown>>;
  diff: string;
  /** The new-file lines of every file the diff touches, by path. */
  newLines: Map<string, string[]>;
}

export async function runFixture(
  fixture: Fixture,
  options: { suppress?: ReadonlySet<string> } = {},
): Promise<RunResult> {
  const diff = diffOf(fixture.files);
  const newLines = new Map<string, string[]>();
  for (const f of fixture.files) if (f.after != null) newLines.set(f.path, f.after);
  const { forge, published } = memoryForge({
    diff,
    pr: {
      title: fixture.pr.title,
      body: fixture.pr.body ?? null,
      author: { login: fixture.pr.author ?? 'octocat', type: 'User' },
      fromFork: fixture.pr.fromFork ?? false,
    },
    repoFiles: fixture.repoFiles ?? {},
    changedFiles: fixture.files.length,
  });
  const diffs = memoryDiffStore();
  let prompt: RunResult['prompt'] = null;
  const gateway: ModelGateway = {
    async complete<T>(input: ModelCallInput<T>): Promise<ModelCallOutput<T>> {
      prompt = { system: input.system, user: input.messages[0]?.content ?? '' };
      return {
        output: input.schema.parse(fixture.model),
        mode: 'tool',
        endpoint: 'chat',
        modelId: 'scripted',
        finishReason: 'stop',
        usage: { input: 1000, output: 200, reasoning: null, cacheRead: null },
        latencyMs: 1,
        repaired: false,
        redactions: { total: 0, byRule: {} },
        artefactIds: [],
      } as ModelCallOutput<T>;
    },
  };
  let recorded: RecordInput | null = null;
  const recorder: PublishRecorder = {
    async record(_orgId, input) {
      recorded = input;
    },
  };
  const cap = fixture.budgetTokens ?? 100_000;
  const reviewer = {
    role: 'correctness' as const,
    slug: 'correctness',
    versionId: 'reviewer-version-1',
    providerModelId: 'provider-model-1',
    operatorNotes: null,
    inputCapTokens: cap,
  };
  const steps: TurnStep[] = [
    createFetchStep({ forge, diffs, loadTarget: async () => ({ repo: REPO, prNumber: 7 }) }),
    createPlanStep({
      diffs,
      loadBudget: async () => ({ inputCapTokens: cap, repoLanguage: 'TypeScript' }),
    }),
    createPromptStep({ diffs, loadReviewer: async () => reviewer, nonce: () => NONCE }),
    createJurorStep({ diffs, loadReviewer: async () => reviewer, gateway, nonce: () => NONCE }),
    createGroundStep({
      diffs,
      loadScope: async () => ({ repositoryId: 'repository-1' }),
      suppressed: async (_turn, fingerprints) =>
        new Map(
          fingerprints
            .filter((f) => options.suppress?.has(f))
            .map((f) => [f, 'dismissed' as const]),
        ),
    }),
    createPublishStep({
      forge,
      recorder,
      loadTarget: async () => ({
        repo: REPO,
        prNumber: 7,
        reviewerName: 'Correctness',
        sessionUrl: null,
      }),
    }),
  ];
  const store = new MemoryTurnStore(TURN);
  const outcome = await runTurn({
    store,
    orgId: TURN.orgId,
    turnId: TURN.turnId,
    steps,
    attempt: 1,
    maxAttempts: 1,
    signal: new AbortController().signal,
  });
  const outputs: RunResult['outputs'] = {};
  for (const [name, step] of store.steps)
    outputs[name] = (step.output ?? {}) as Record<string, unknown>;
  return {
    fixtureId: fixture.id,
    outcome,
    prompt,
    review: published[0] ?? null,
    recorded,
    outputs,
    diff,
    newLines,
  };
}

/** Runs a fixture, first once to learn the fingerprints it grounds when some are to be treated as already dismissed. */
export async function evaluate(fixture: Fixture): Promise<RunResult> {
  if (fixture.dismissFirst === undefined || fixture.dismissFirst.length === 0)
    return runFixture(fixture);
  const first = await runFixture(fixture);
  const grounded = ((first.outputs['ground']?.['grounded'] ?? []) as { fingerprint: string }[]).map(
    (g) => g.fingerprint,
  );
  const suppress = new Set(
    fixture.dismissFirst.map((i) => grounded[i]).filter((f): f is string => f !== undefined),
  );
  return runFixture(fixture, { suppress });
}

export { HEAD };
