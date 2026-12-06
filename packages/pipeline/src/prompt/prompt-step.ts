// The third step of a review turn: prompt (WP 1-31). It assembles the juror's prompt from what `fetch` and
// `plan` recorded, refuses a prompt over the model's input cap (a turn stops with a recorded reason; it is
// never trimmed silently), and records the hash of every part with the turn. The juror step (WP 1-32)
// builds the same prompt again for the real request, with its own fresh nonce, and checks that its
// `content_sha256` equals the one recorded here.

import type { DiffStore, JobJson } from '@jury-forge/contracts';
import { StepFailure } from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';
import { type BuiltPrompt, buildJurorPrompt, type JurorRole, ROLE_PROMPTS } from './build.ts';
import { splitDiffPatches } from './patches.ts';

export const PROMPT_STEP = 'prompt';

export interface PromptReviewer {
  /** The reviewer's role: the built-in prompt it uses. */
  role: string;
  slug: string;
  versionId: string;
  /** The `provider_models` row the reviewer's version is bound to. */
  providerModelId: string;
  /** The operator's own notes on this reviewer version: trusted configuration. */
  operatorNotes: string | null;
  /** The input cap of this reviewer's model (Q-031). */
  inputCapTokens: number;
}

export interface PromptStepDeps {
  diffs: DiffStore;
  /** The reviewer this turn runs; null when none can (the router already said so). */
  loadReviewer: (turn: StepContext['turn']) => Promise<PromptReviewer | null>;
  /** Tests pass a fixed nonce. */
  nonce?: () => string;
}

interface FetchOutput {
  pr: {
    number: number;
    title: string;
    body?: string | null;
    base_ref: string;
    head_ref: string;
    author: string;
    from_fork: boolean;
  };
  diff: { status: string; artefact_id?: string };
  instructions: {
    base_sha: string;
    files: { path: string; apply_to: string[] | null; content: string }[];
    changed_by_pr: string[];
  };
}

interface PlanOutput {
  order: string[];
  manifest: { path: string; state: string; reason: string | null }[];
  reviewable: boolean;
}

/** The prompt for a turn, from the stored outputs of the steps before it. */
export async function assemblePrompt(
  context: Pick<StepContext, 'turn' | 'outputs'>,
  deps: Pick<PromptStepDeps, 'diffs'>,
  reviewer: PromptReviewer,
  nonce?: string,
): Promise<BuiltPrompt> {
  const fetched = context.outputs.get('fetch') as FetchOutput | undefined;
  const plan = context.outputs.get('plan') as PlanOutput | undefined;
  if (fetched === undefined || plan === undefined)
    throw new StepFailure('terminal', 'prompt_without_plan');
  if (!plan.reviewable || fetched.diff.artefact_id === undefined) {
    // A review of nothing is not sent: the turn says so instead.
    throw new StepFailure('terminal', 'nothing_to_review');
  }
  if (!(reviewer.role in ROLE_PROMPTS)) throw new StepFailure('terminal', 'unknown_reviewer_role');
  const bytes = await deps.diffs.get(context.turn.orgId, fetched.diff.artefact_id);
  if (bytes === null) throw new StepFailure('terminal', 'nothing_to_review');
  const patches = splitDiffPatches(new TextDecoder().decode(bytes), plan.order);
  return buildJurorPrompt({
    role: reviewer.role as JurorRole,
    operatorNotes: reviewer.operatorNotes,
    pr: {
      number: fetched.pr.number,
      title: fetched.pr.title,
      body: fetched.pr.body ?? null,
      baseRef: fetched.pr.base_ref,
      headRef: fetched.pr.head_ref,
      author: fetched.pr.author,
      fromFork: fetched.pr.from_fork,
    },
    instructions: {
      baseSha: fetched.instructions.base_sha,
      files: fetched.instructions.files.map((f) => ({
        path: f.path,
        applyTo: f.apply_to,
        content: f.content,
      })),
      changedByPr: fetched.instructions.changed_by_pr.length > 0,
    },
    patches,
    notReviewed: plan.manifest.filter((e) => e.state === 'summarised' || e.state === 'skipped'),
    ...(nonce === undefined ? {} : { nonce }),
  });
}

export function createPromptStep(deps: PromptStepDeps): TurnStep {
  return {
    name: PROMPT_STEP,
    input: (context) => {
      const plan = context.outputs.get('plan') as { fitted_tokens?: number } | undefined;
      return { turn_id: context.turn.turnId, fitted_tokens: plan?.fitted_tokens ?? null };
    },
    async run(_input, context): Promise<StepResult> {
      const reviewer = await deps.loadReviewer(context.turn);
      if (reviewer === null) throw new StepFailure('terminal', 'no_reviewer');
      const built = await assemblePrompt(context, deps, reviewer, deps.nonce?.());
      if (built.record.tokens > reviewer.inputCapTokens) {
        // The plan fitted the patches to the cap less a reserve; if the prompt is still over, stop.
        throw new StepFailure('budget', 'prompt_over_cap');
      }
      return {
        output: {
          reviewer: { slug: reviewer.slug, version_id: reviewer.versionId },
          cap_tokens: reviewer.inputCapTokens,
          record: built.record as unknown as JobJson,
        },
      };
    },
  };
}
