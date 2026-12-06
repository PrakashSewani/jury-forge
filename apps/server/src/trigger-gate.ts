// Who may start a turn: the server's half of the conversation safety core (ADR-0024 sections 1 and 2;
// WP 1-26). The rules are `decideTrigger` and `decideBudget` in `domain`; this reads the facts they
// need (the App's identity, the sender's repository permission from GitHub), applies them, and audits
// every refusal. Fail closed: a permission that cannot be read grants nothing; a host outage retries the
// delivery instead of guessing.
//
// A review request (label, Check Run action) is evaluated and handed on. A reply is evaluated by
// `evaluateReply`, which WP 1-36 calls once it knows the thread and whether the comment mentions the
// product: the webhook alone cannot say whether a comment is addressed to Jury Forge.

import { type ForgeAdapter, ForgeError } from '@jury-forge/contracts';
import {
  type BudgetDecision,
  decideBudget,
  decideTrigger,
  type RepoPermission,
  type SelfIdentity,
  type SkipReason,
  type TriggerDecision,
  type WebhookIntent,
} from '@jury-forge/domain';
import {
  appendAudit,
  type BudgetQuery,
  type ClaimedDelivery,
  readBudgetCounts,
  readGithubApp,
  type Store,
} from '@jury-forge/store';

type ReviewIntent = Extract<WebhookIntent, { kind: 'review_requested' }>;
type ReplyIntent = Extract<WebhookIntent, { kind: 'reply' }>;

export interface TriggerGateDeps {
  store: Store;
  /** The adapter for this org, or null before the GitHub App exists. */
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** Called with each review request that is allowed to start. The session and turn start here (WP 1-27). */
  onAdmitted?: (admitted: Admitted) => Promise<void>;
  /** Defaults to the stored App's id and slug. */
  selfIdentity?: () => Promise<SelfIdentity | null>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface Admitted {
  intent: ReviewIntent;
  delivery: ClaimedDelivery;
  /** The pull request's content comes from outside the repository and is labelled untrusted. */
  untrusted: boolean;
}

async function selfOf(deps: TriggerGateDeps): Promise<SelfIdentity | null> {
  if (deps.selfIdentity !== undefined) return deps.selfIdentity();
  const app = await readGithubApp(deps.store);
  return app === null ? null : { appId: app.appId, slug: app.slug };
}

const repoOf = (intent: ReviewIntent | ReplyIntent, installationId: number) => {
  const [owner = '', name = ''] = intent.repo.fullName.split('/');
  return { installationId, owner, name };
};

/** A permission from the host; null when it could not be read for a reason a retry will not fix. */
async function permissionOf(
  forge: ForgeAdapter,
  intent: ReviewIntent | ReplyIntent,
): Promise<RepoPermission | null> {
  try {
    return await forge.getCollaboratorPermission(
      repoOf(intent, intent.installationId),
      intent.sender.login,
    );
  } catch (error) {
    // An outage or a limit is not an answer: the delivery is retried, not refused.
    if (
      error instanceof ForgeError &&
      (error.code === 'unavailable' || error.code === 'rate_limited')
    ) {
      throw error;
    }
    return null;
  }
}

async function auditRefusal(
  deps: TriggerGateDeps,
  orgId: string,
  intent: ReviewIntent | ReplyIntent,
  delivery: ClaimedDelivery,
  reason: SkipReason | `budget_${string}`,
): Promise<void> {
  await appendAudit(deps.store.forOrg(orgId), {
    actorType: 'system',
    action: 'trigger.refused',
    targetType: 'pull_request',
    targetId: `${intent.repo.fullName}#${intent.prNumber}`,
    // The public login and what was refused: no comment text, no payload.
    after: {
      reason,
      intent: intent.kind,
      actor: intent.sender.login,
      delivery: delivery.deliveryId,
    },
  });
}

/** The listener the ingest job calls for each intent: it decides review requests. */
export function triggerListener(
  deps: TriggerGateDeps,
  orgIdOf: () => Promise<string>,
): (intent: WebhookIntent, delivery: ClaimedDelivery) => Promise<void> {
  return async (intent, delivery) => {
    if (intent.kind !== 'review_requested') return;
    const orgId = await orgIdOf();
    const self = await selfOf(deps);
    const forge = await deps.forgeFor(orgId);
    if (self === null || forge === null) {
      // Before the App exists nothing can be asked or answered: refuse, and say why.
      deps.log?.(
        'warn',
        'A review was requested before the GitHub App exists; it was not started.',
      );
      await auditRefusal(deps, orgId, intent, delivery, 'permission_unknown');
      return;
    }
    // A bot is refused whatever it may do, so there is nothing to ask the host about it.
    const person = intent.sender.type === 'User' && !intent.sender.login.endsWith('[bot]');
    const permission = person ? await permissionOf(forge, intent) : null;
    const decision = decideTrigger({
      kind: 'review',
      actor: {
        login: intent.sender.login,
        type: intent.sender.type,
        id: intent.sender.id,
        association: null,
        permission,
      },
      self,
      performedViaAppId: null,
      pr: { authorLogin: intent.prAuthor, fromFork: intent.fromFork },
      addressed: true,
    });
    if (decision.action === 'skip') {
      await auditRefusal(deps, orgId, intent, delivery, decision.reason);
      deps.log?.('info', `A review request was refused (${decision.reason}).`);
      return;
    }
    await deps.onAdmitted?.({ intent, delivery, untrusted: decision.untrusted });
  };
}

export type ReplyVerdict =
  | { action: 'start'; untrusted: boolean }
  | { action: 'skip'; reason: SkipReason }
  | {
      action: 'stop';
      limit: Extract<BudgetDecision, { action: 'stop' }>['limit'];
      postHandOff: boolean;
    };

/**
 * Whether a reply may start a turn: the trigger rules, then the budgets. `addressed` is the caller's:
 * the comment is in a thread Jury Forge started, or mentions it. Refusals are audited here; recording a
 * budget stop and posting the hand-off message are the reply turn's (WP 1-36), which has the thread.
 */
export async function evaluateReply(
  deps: TriggerGateDeps,
  orgId: string,
  intent: ReplyIntent,
  delivery: ClaimedDelivery,
  input: { addressed: boolean; budget: Omit<BudgetQuery, 'orgId' | 'actorLogin'> },
): Promise<ReplyVerdict> {
  const self = await selfOf(deps);
  if (self === null) {
    await auditRefusal(deps, orgId, intent, delivery, 'permission_unknown');
    return { action: 'skip', reason: 'permission_unknown' };
  }
  const decision: TriggerDecision = decideTrigger({
    kind: 'reply',
    actor: {
      login: intent.sender.login,
      type: intent.sender.type,
      id: intent.sender.id,
      association: intent.association,
      permission: null,
    },
    self,
    performedViaAppId: intent.performedViaAppId,
    pr: { authorLogin: intent.prAuthor, fromFork: intent.fromFork },
    addressed: input.addressed,
  });
  if (decision.action === 'skip') {
    // A comment between people is not a refusal worth a row each: only ones that were meant for us.
    if (decision.reason !== 'not_addressed')
      await auditRefusal(deps, orgId, intent, delivery, decision.reason);
    return decision;
  }
  const counts = await readBudgetCounts(deps.store, {
    ...input.budget,
    orgId,
    actorLogin: intent.sender.login,
  });
  const budget = decideBudget('reply', counts);
  if (budget.action === 'stop') {
    await auditRefusal(deps, orgId, intent, delivery, `budget_${budget.limit}`);
    return budget;
  }
  return { action: 'start', untrusted: decision.untrusted };
}
