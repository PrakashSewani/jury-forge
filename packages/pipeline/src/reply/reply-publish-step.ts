// The last step of a reply turn (WP 1-36): posts the reply where the conversation is, once. A reply to an inline
// thread goes in the thread; a reply to a comment outside any thread goes on the pull request. The reply carries a
// hidden marker with its turn's id; a retry finds the reply it already posted and posts nothing more. Then the
// agent's message is recorded and each version it answered is marked, so none is answered twice.

import {
  type ForgeAdapter,
  ForgeError,
  type ForgeRepo,
  type JobJson,
  type ReplyRecorder,
} from '@jury-forge/contracts';
import { planReplyPost, replyMarker, StepFailure } from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const REPLY_PUBLISH_STEP = 'reply-publish';

export interface ReplyTarget {
  repo: ForgeRepo;
  prNumber: number;
  /** The inline comment that started the thread, or null for a reply on the pull request itself. */
  rootCommentId: number | null;
  threadId: string | null;
  /** The App's bot login: only a reply it wrote is ours. */
  botLogin: string;
}

export interface ReplyPublishDeps {
  forge: ForgeAdapter;
  recorder: ReplyRecorder;
  loadTarget: (turn: StepContext['turn']) => Promise<ReplyTarget | null>;
}

interface ReplyOutput {
  skipped: string | null;
  stance?: string;
  reply?: string;
  answering_version_ids: string[];
}

function asFailure(error: unknown): unknown {
  if (!(error instanceof ForgeError)) return error;
  switch (error.code) {
    case 'unavailable':
    case 'rate_limited':
      return new StepFailure('transient', 'forge_unavailable', undefined, { cause: error });
    case 'not_found':
      return new StepFailure('terminal', 'pr_not_found', undefined, { cause: error });
    case 'unauthorized':
    case 'forbidden':
      return new StepFailure('terminal', 'forge_access', undefined, { cause: error });
    default:
      return new StepFailure('terminal', 'forge_rejected', undefined, { cause: error });
  }
}

export function createReplyPublishStep(deps: ReplyPublishDeps): TurnStep {
  return {
    name: REPLY_PUBLISH_STEP,
    input: (context) => {
      const reply = context.outputs.get('reply') as { prompt_sha256?: string } | undefined;
      return { turn_id: context.turn.turnId, prompt_sha256: reply?.prompt_sha256 ?? null };
    },
    async run(_input, context): Promise<StepResult> {
      const reply = context.outputs.get('reply') as ReplyOutput | undefined;
      if (reply === undefined) throw new StepFailure('terminal', 'publish_without_ground');
      if (reply.skipped !== null || reply.reply === undefined)
        return { output: { posted: false, reason: reply.skipped } };
      const target = await deps.loadTarget(context.turn);
      if (target === null) throw new StepFailure('terminal', 'pr_not_found');
      const ref = { repo: target.repo, number: target.prNumber };
      const plan = planReplyPost({
        reply: reply.reply,
        stance: reply.stance ?? 'unsure',
        turnId: context.turn.turnId,
      });
      const marker = replyMarker(context.turn.turnId);

      try {
        // Already posted by an earlier attempt of this turn? Then it is not posted again.
        let commentId: number | null = null;
        if (target.rootCommentId !== null) {
          const threads = await deps.forge.listReviewThreads(ref);
          for (const thread of threads) {
            const mine = thread.comments.find(
              (c) =>
                c.body.includes(marker) &&
                c.author.login.toLowerCase() === target.botLogin.toLowerCase(),
            );
            if (mine !== undefined) commentId = mine.id;
          }
        } else {
          commentId =
            (await deps.forge.findIssueCommentByMarker(ref, marker, target.botLogin))?.id ?? null;
        }
        const already = commentId !== null;
        if (commentId === null) {
          commentId =
            target.rootCommentId !== null
              ? (await deps.forge.replyToReviewComment(ref, target.rootCommentId, plan.body)).id
              : (await deps.forge.createIssueComment(ref, plan.body)).id;
        }
        await deps.recorder.record(context.turn.orgId, {
          turnId: context.turn.turnId,
          sessionId: context.turn.sessionId,
          threadId: target.threadId,
          versionIds: reply.answering_version_ids,
          commentId,
          authorLogin: target.botLogin,
          body: plan.body,
        });
        return {
          output: {
            posted: true,
            already_posted: already,
            replaced: plan.replaced,
            comment_id: commentId,
          } as Record<string, JobJson>,
        };
      } catch (error) {
        throw asFailure(error);
      }
    },
  };
}
