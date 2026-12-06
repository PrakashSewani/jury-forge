// The model step of a reply turn (agentic-review-sessions §4; ADR-0024 sections 2 and 3; WP 1-36). The reviewer
// that raised the finding answers the reply, through the gateway, in the structured-output mode its model's probe
// passed, under the same caps as a review. It answers only the versions of people's messages the turn has not
// answered (each version at most once), and what it read is recorded so the version answered is exactly that one.
//
// What it will not do is its own business only in code: it cannot post, resolve a thread, approve, or call a tool.
// It returns a stance and a short text; the next step posts it.

import {
  type DiffStore,
  type JobJson,
  type ModelGateway,
  type ReplyOutput,
  ReplyOutputSchema,
} from '@jury-forge/contracts';
import { StepFailure, splitDiff } from '@jury-forge/domain';
import { buildReplyPrompt, type ReplyPromptInput } from '../prompt/build-reply.ts';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const REPLY_STEP = 'reply';
export const REPLY_MAX_OUTPUT_TOKENS = 1_000;
export const REPLY_TIMEOUT_MS = 2 * 60 * 1000;

export interface ReplyContext {
  reviewer: {
    slug: string;
    versionId: string;
    providerModelId: string;
    inputCapTokens: number;
    operatorNotes: string | null;
  };
  finding: ReplyPromptInput['finding'];
  /** The thread, oldest first; `answer` marks the versions this turn is to answer. */
  thread: (ReplyPromptInput['thread'][number] & { versionId: string })[];
}

export interface ReplyStepDeps {
  diffs: DiffStore;
  /** What the turn needs to know about its thread; null when the thread or the session is gone. */
  loadContext: (turn: StepContext['turn']) => Promise<ReplyContext | null>;
  gateway: ModelGateway;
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

export function createReplyStep(deps: ReplyStepDeps): TurnStep {
  return {
    name: REPLY_STEP,
    input: (context) => {
      const fetched = context.outputs.get('fetch') as { diff?: { sha256?: string } } | undefined;
      return { turn_id: context.turn.turnId, diff_sha256: fetched?.diff?.sha256 ?? null };
    },
    async run(_input, context): Promise<StepResult> {
      const fetched = context.outputs.get('fetch') as FetchOutput | undefined;
      if (fetched === undefined) throw new StepFailure('terminal', 'reply_without_fetch');
      const ctx = await deps.loadContext(context.turn);
      if (ctx === null) throw new StepFailure('terminal', 'pr_not_found');

      const answering = ctx.thread.filter((m) => m.role === 'user' && m.answer);
      // Nothing is waiting for an answer (already answered, or an edit that asked for nothing): no call is made.
      if (answering.length === 0)
        return { output: { skipped: 'nothing_to_answer', answering_version_ids: [] } };

      // The file's patch at the head commit now.
      let diff: ReplyPromptInput['diff'] = null;
      if (ctx.finding !== null) {
        let patch: string | null = null;
        if (fetched.diff.artefact_id !== undefined) {
          const bytes = await deps.diffs.get(context.turn.orgId, fetched.diff.artefact_id);
          if (bytes !== null) {
            patch =
              splitDiff(new TextDecoder().decode(bytes)).find((p) => p.path === ctx.finding?.path)
                ?.patch ?? null;
          }
        }
        diff = { path: ctx.finding.path, patch };
      }

      const built = buildReplyPrompt({
        operatorNotes: ctx.reviewer.operatorNotes,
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
        finding: ctx.finding,
        thread: ctx.thread.map(({ versionId: _id, ...m }) => m),
        diff,
        ...(deps.nonce === undefined ? {} : { nonce: deps.nonce() }),
      });
      if (built.record.tokens > ctx.reviewer.inputCapTokens)
        throw new StepFailure('budget', 'prompt_over_cap');

      const answer = await deps.gateway.complete<ReplyOutput>({
        providerModelId: ctx.reviewer.providerModelId,
        system: built.system,
        messages: built.messages,
        schema: ReplyOutputSchema,
        schemaName: 'reply_output',
        maxOutputTokens: REPLY_MAX_OUTPUT_TOKENS,
        maxInputTokens: ctx.reviewer.inputCapTokens,
        inputTokensEstimate: built.record.tokens,
        timeoutMs: REPLY_TIMEOUT_MS,
        signal: context.signal,
      });

      return {
        tokens: answer.usage.input + answer.usage.output,
        output: {
          skipped: null,
          stance: answer.output.stance,
          reply: answer.output.reply,
          // Exactly the versions this reply read and answers.
          answering_version_ids: answering.map((m) => m.versionId),
          reviewer: { slug: ctx.reviewer.slug, version_id: ctx.reviewer.versionId },
          model: { id: answer.modelId, mode: answer.mode, repaired: answer.repaired },
          usage: { ...answer.usage },
          redactions: { total: answer.redactions.total },
          artefacts: answer.artefactIds.map((a) => ({ request: a.request, response: a.response })),
          prompt_sha256: built.record.content_sha256,
        } as Record<string, JobJson>,
      };
    },
  };
}
