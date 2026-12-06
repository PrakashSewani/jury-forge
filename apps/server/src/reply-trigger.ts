// A person's comment on a reviewed pull request, from "it was kept as a version" to "a turn will answer it"
// (ADR-0024 sections 1 to 3; agentic-review-sessions §3; WP 1-36). In this order, and each can end it:
//
//   1. the comment's version is one to answer (never twice; an edit only with a mention or a waiting thread);
//   2. it is addressed to Jury Forge: in one of our threads, or a mention of the App;
//   3. the safety core allows it (who may, never a bot or the App itself) and the budgets have room (6 agent replies
//      a thread, 40 turns a session for each generation, 10 reply turns a user an hour);
//   4. one queued turn answers the burst: replies that arrive while it waits join it (so they count once), and its
//      job runs after a short window so that a person finishing a thought is answered once.
//
// A budget that is reached stops the turn, records the stop, and says so **once** in a fixed message that quotes
// nothing anyone wrote.

import type { ForgeAdapter, JobQueue, JobSpec } from '@jury-forge/contracts';
import { handOffMessage, mentionsApp, type WebhookIntent } from '@jury-forge/domain';
import {
  type ClaimedDelivery,
  decideForVersion,
  readGithubApp,
  recordBudgetStop,
  type Store,
  upsertReplyTurn,
} from '@jury-forge/store';
import type { observeReply } from './observe-reply.ts';
import { evaluateReply, type TriggerGateDeps } from './trigger-gate.ts';
import { TURN_MAX_ATTEMPTS, TURN_TASK } from './turn-job.ts';

type ReplyIntent = Extract<WebhookIntent, { kind: 'reply' }>;
type Observed = NonNullable<Awaited<ReturnType<typeof observeReply>>>;

/** Replies that arrive within this window of the first one are answered together. */
export const REPLY_DEBOUNCE_MS = 30_000;

export interface ReplyTriggerDeps extends Omit<TriggerGateDeps, 'onAdmitted'> {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  queue: Pick<JobQueue<Store>, 'enqueue'>;
  debounceMs?: number;
  now?: () => number;
}

export type ReplyOutcome =
  | { action: 'kept' }
  | { action: 'queued'; turnId: string; created: boolean }
  | { action: 'budget_stopped'; limit: 'thread' | 'session' | 'user'; handOffPosted: boolean }
  | { action: 'skipped'; reason: string };

export async function handleReply(
  deps: ReplyTriggerDeps,
  orgId: string,
  intent: ReplyIntent,
  delivery: ClaimedDelivery,
  observed: Observed,
): Promise<ReplyOutcome> {
  // The App's own comments are kept (as the agent's) and never answered.
  if (observed.role === 'agent') return { action: 'kept' };
  // The App's slug, to read a mention: the identity the safety core uses, else the stored App's.
  const slug = deps.selfIdentity
    ? ((await deps.selfIdentity())?.slug ?? null)
    : ((await readGithubApp(deps.store))?.slug ?? null);
  if (slug === null) return { action: 'skipped', reason: 'no_app' };

  const decision = await decideForVersion(deps.store, orgId, observed.versionId, slug);
  if (decision !== 'answer') return { action: 'skipped', reason: decision };

  const addressed = observed.threadId !== null || mentionsApp(intent.body ?? '', slug);
  const verdict = await evaluateReply(deps, orgId, intent, delivery, {
    addressed,
    budget: {
      sessionId: observed.sessionId,
      generation: observed.generation,
      threadId: observed.threadId,
    },
  });
  if (verdict.action === 'skip') return { action: 'skipped', reason: verdict.reason };

  if (verdict.action === 'stop') {
    await recordBudgetStop(deps.store, {
      orgId,
      sessionId: observed.sessionId,
      generation: observed.generation,
      threadId: observed.threadId,
      actorLogin: intent.sender.login,
      limit: verdict.limit,
      trigger: 'reply',
    });
    if (verdict.postHandOff)
      await postHandOff(deps, orgId, intent, observed, handOffMessage(verdict.limit));
    return { action: 'budget_stopped', limit: verdict.limit, handOffPosted: verdict.postHandOff };
  }

  const turn = await upsertReplyTurn(deps.store, orgId, {
    sessionId: observed.sessionId,
    generation: observed.generation,
    threadId: observed.threadId,
    actorLogin: intent.sender.login,
  });
  const now = (deps.now ?? Date.now)();
  const spec: JobSpec = {
    task: TURN_TASK,
    payload: { org_id: orgId, turn_id: turn.turnId, session_id: observed.sessionId },
    serialKey: `session:${observed.sessionId}`,
    // The window opens at the first reply: later ones join the queued turn and the first job answers them all.
    runAt: new Date(now + (deps.debounceMs ?? REPLY_DEBOUNCE_MS)),
    maxAttempts: TURN_MAX_ATTEMPTS,
  };
  if (turn.created) await deps.queue.enqueue(spec);
  return { action: 'queued', turnId: turn.turnId, created: turn.created };
}

/** The one hand-off message, as a reply in the thread (or on the pull request): fixed text, best effort. */
async function postHandOff(
  deps: ReplyTriggerDeps,
  orgId: string,
  intent: ReplyIntent,
  observed: Observed,
  text: string,
): Promise<void> {
  const forge = await deps.forgeFor(orgId);
  if (forge === null) return;
  const [owner = '', name = ''] = intent.repo.fullName.split('/');
  const ref = {
    repo: { installationId: intent.installationId, owner, name },
    number: intent.prNumber,
  };
  try {
    const root = intent.inReplyToId ?? intent.commentId;
    if (observed.threadId !== null && root !== null)
      await forge.replyToReviewComment(ref, root, text);
    else await forge.createIssueComment(ref, text);
  } catch {
    deps.log?.('warn', 'The hand-off message could not be posted.');
  }
}
