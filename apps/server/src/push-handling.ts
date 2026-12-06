// A push to a reviewed pull request (WP 1-39; agentic-review-sessions §1, §4): the session moves to a new
// generation, a turn started for the old head is stopped (it never publishes), and the Check Run of the old
// head says so instead of sitting in progress. Nothing new is started: a push does not review (automatic review
// is opt-in config-as-code, and a manual request is the way in), and findings are left as they are (Q-074).
//
// Only a pull request that already has a session is touched; a push to any other creates nothing. The Check Run is
// told best-effort: the generation has moved whether or not the host could be reached.

import type { ForgeAdapter } from '@jury-forge/contracts';
import type { WebhookIntent } from '@jury-forge/domain';
import {
  advanceGeneration,
  readReportTarget,
  type Store,
  type SupersededTurn,
} from '@jury-forge/store';
import { type ReporterFactoryDeps, reporterFor } from './review-start.ts';

export interface PushDeps extends ReporterFactoryDeps {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export type PushResult =
  | { action: 'ignored'; reason: 'no_head' | 'no_session' | 'unchanged' }
  | { action: 'advanced'; generation: number; superseded: number };

type Pushed = Extract<WebhookIntent, { kind: 'pr_pushed' }>;

export async function handlePush(
  deps: PushDeps,
  orgId: string,
  intent: Pushed,
): Promise<PushResult> {
  if (intent.headSha === null) return { action: 'ignored', reason: 'no_head' };
  const result = await advanceGeneration(deps.store, orgId, {
    installationExternalId: intent.installationId,
    repositoryExternalId: intent.repo.externalId,
    prNumber: intent.prNumber,
    headSha: intent.headSha,
  });
  if (result.outcome === 'no_session') return { action: 'ignored', reason: 'no_session' };
  if (result.outcome === 'unchanged') return { action: 'ignored', reason: 'unchanged' };
  deps.log?.(
    'info',
    `${intent.repo.fullName}#${intent.prNumber} was pushed: generation ${result.generation}, ${result.superseded.length} turn(s) stopped.`,
  );
  for (const turn of result.superseded) {
    try {
      await cancelCheck(deps, orgId, result.sessionId, turn);
    } catch {
      deps.log?.('warn', `push: the Check Run of turn ${turn.turnId} could not be completed.`);
    }
  }
  return {
    action: 'advanced',
    generation: result.generation,
    superseded: result.superseded.length,
  };
}

async function cancelCheck(
  deps: PushDeps,
  orgId: string,
  sessionId: string,
  turn: SupersededTurn,
): Promise<void> {
  // A reply turn has no Check Run of its own (it belongs to the review).
  if (turn.headSha === null || turn.trigger === 'reply') return;
  const target = await readReportTarget(deps.store, orgId, sessionId);
  if (target === null) return;
  const reporter = await reporterFor(deps, orgId, target.installationId);
  if (reporter === null) return;
  const [owner = '', name = ''] = target.fullName.split('/');
  await reporter.report(
    {
      orgId,
      sessionId,
      generation: turn.generation,
      repo: { installationId: target.installationExternalId, owner, name },
      prNumber: target.prNumber,
      headSha: turn.headSha,
      trigger: turn.trigger === 'label' ? 'label' : turn.trigger === 'ui' ? 'ui' : 'check_run',
      fromFork: null,
    },
    { phase: 'cancelled', by: 'pr_pushed' },
  );
}
