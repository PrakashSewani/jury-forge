// The fourth step of a review turn: the juror (ai-pipeline.md §2 `review`; WP 1-32). The built-in
// Correctness reviewer reads the planned diff and proposes findings, through the model gateway, in the
// structured-output mode its model's capability probe passed. PR review runs no tool loop: the context is
// the prompt, and nothing else.
//
// Before anything is sent the step rebuilds the prompt (with a fresh nonce) and checks it against the hash
// the `prompt` step recorded: if the plan, the diff, or the rules moved in between, the request is not
// sent. A finding here is a proposal. The next step (ground) checks each one against the commit; nothing
// published has only a model's word.

import {
  type DiffStore,
  type Finding,
  type JobJson,
  type JurorOutput,
  JurorOutputSchema,
  type ModelGateway,
} from '@jury-forge/contracts';
import { StepFailure } from '@jury-forge/domain';
import { assemblePrompt, type PromptReviewer } from '../prompt/prompt-step.ts';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const JUROR_STEP = 'juror';
/** The output cap of one juror call: the hard cap of Q-031. */
export const JUROR_MAX_OUTPUT_TOKENS = 4_000;
/** One call may take this long; a turn as a whole is held to ten minutes (Q-031). */
export const JUROR_TIMEOUT_MS = 5 * 60 * 1000;

export interface JurorStepDeps {
  diffs: DiffStore;
  loadReviewer: (turn: StepContext['turn']) => Promise<PromptReviewer | null>;
  gateway: ModelGateway;
  /** Tests pass a fixed nonce; the default is a fresh random one for every call. */
  nonce?: () => string;
  timeoutMs?: number;
}

export function createJurorStep(deps: JurorStepDeps): TurnStep {
  return {
    name: JUROR_STEP,
    input: (context) => {
      const recorded = context.outputs.get('prompt') as
        | { record?: { content_sha256?: string } }
        | undefined;
      return {
        turn_id: context.turn.turnId,
        prompt_sha256: recorded?.record?.content_sha256 ?? null,
      };
    },
    async run(_input, context): Promise<StepResult> {
      const reviewer = await deps.loadReviewer(context.turn);
      if (reviewer === null) throw new StepFailure('terminal', 'no_reviewer');
      // Throws `nothing_to_review` when the plan found nothing it could read: a review of nothing is
      // never sent, and so never comes back as a clean one.
      const built = await assemblePrompt(context, deps, reviewer, deps.nonce?.());

      const recorded = context.outputs.get('prompt') as
        | { record?: { content_sha256?: string } }
        | undefined;
      if (recorded?.record?.content_sha256 !== built.record.content_sha256) {
        throw new StepFailure('terminal', 'prompt_drift');
      }

      const answer = await deps.gateway.complete<JurorOutput>({
        providerModelId: reviewer.providerModelId,
        system: built.system,
        messages: built.messages,
        schema: JurorOutputSchema,
        schemaName: 'juror_output',
        maxOutputTokens: JUROR_MAX_OUTPUT_TOKENS,
        maxInputTokens: reviewer.inputCapTokens,
        inputTokensEstimate: built.record.tokens,
        timeoutMs: deps.timeoutMs ?? JUROR_TIMEOUT_MS,
        signal: context.signal,
      });

      return {
        tokens: answer.usage.input + answer.usage.output,
        output: {
          reviewer: { slug: reviewer.slug, version_id: reviewer.versionId },
          summary: answer.output.summary,
          // Numbered in the order the model gave them, so a later step can name one.
          findings: answer.output.findings.map((f: Finding, index) => ({ index, ...f })) as JobJson,
          model: {
            id: answer.modelId,
            mode: answer.mode,
            endpoint: answer.endpoint,
            finish_reason: answer.finishReason,
            repaired: answer.repaired,
          },
          usage: { ...answer.usage },
          latency_ms: answer.latencyMs,
          redactions: { total: answer.redactions.total, by_rule: { ...answer.redactions.byRule } },
          artefacts: answer.artefactIds.map((a) => ({ request: a.request, response: a.response })),
          prompt_sha256: built.record.content_sha256,
        },
      };
    },
  };
}
