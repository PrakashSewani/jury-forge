// The stuck-turn sweep (job-pipeline.md; review-progress-and-completion §5, RP-03; WP 1-28a): every five
// minutes a turn that has been `running` longer than the threshold (twenty minutes by default) fails as
// `stuck`, and its Check Run is completed with the failure's words and remedy, so a review that died with
// its worker does not sit "reviewing" forever. The retry is explicit (the Check Run action), as for any failure.

import type { CheckPhase } from '@jury-forge/domain';
import { failStuckTurns, readReportTarget, type Store, type StuckTurn } from '@jury-forge/store';
import type { ReportContext } from './check-run-reporter.ts';
import { type ReporterFactoryDeps, reporterFor } from './review-start.ts';

export const STUCK_SWEEP_TASK = 'cron:stuck-turn-sweep';
export const STUCK_SWEEP_CRON = '*/5 * * * *';
export const DEFAULT_STUCK_AFTER_MS = 20 * 60 * 1000;

export interface StuckSweepDeps extends ReporterFactoryDeps {
  store: Store;
  thresholdMs?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const TRIGGER: Record<string, ReportContext['trigger']> = {
  label: 'label',
  check_run: 'check_run',
  ui: 'ui',
};

export async function sweepStuckTurns(deps: StuckSweepDeps, orgId: string): Promise<StuckTurn[]> {
  const stuck = await failStuckTurns(deps.store, orgId, {
    thresholdMs: deps.thresholdMs ?? DEFAULT_STUCK_AFTER_MS,
    ...(deps.now === undefined ? {} : { now: deps.now() }),
  });
  for (const turn of stuck) {
    deps.log?.(
      'warn',
      `stuck-turn sweep: turn ${turn.turnId} failed after ${Math.round((deps.thresholdMs ?? DEFAULT_STUCK_AFTER_MS) / 60000)} min.`,
    );
    try {
      await report(deps, orgId, turn, { phase: 'failed', reason: 'stuck' });
    } catch {
      // The turn is already failed; a Check Run that could not be updated now is left for the next run
      // of the review. It must not stop the rest of the sweep.
      deps.log?.(
        'warn',
        `stuck-turn sweep: the Check Run of turn ${turn.turnId} could not be completed.`,
      );
    }
  }
  return stuck;
}

async function report(
  deps: StuckSweepDeps,
  orgId: string,
  turn: StuckTurn,
  phase: CheckPhase,
): Promise<void> {
  if (turn.headSha === null) return;
  const target = await readReportTarget(deps.store, orgId, turn.sessionId);
  if (target === null) return;
  const reporter = await reporterFor(deps, orgId, target.installationId);
  if (reporter === null) return;
  const [owner = '', name = ''] = target.fullName.split('/');
  await reporter.report(
    {
      orgId,
      sessionId: turn.sessionId,
      generation: turn.generation,
      repo: { installationId: target.installationExternalId, owner, name },
      prNumber: target.prNumber,
      headSha: turn.headSha,
      trigger: TRIGGER[turn.trigger] ?? 'policy',
      fromFork: null,
    },
    phase,
  );
}
