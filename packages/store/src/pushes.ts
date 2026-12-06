// Push handling, the basic form (WP 1-39; agentic-review-sessions §1 and §4; ADR-0024 §5). A `synchronize` event
// moves the session to a new generation, which is what makes a turn started for the old head stale: the runner
// ends such a turn at its next step, and the publish step refuses a head that moved. This also says so in the
// turns' own records, so nothing reads as running that will never finish.
//
// It is safe to repeat. The session remembers the head its generation is for; a push that names that head
// moves nothing, so a redelivered event does not count twice against the budgets. One transaction with the
// audit row. It does not touch findings: re-anchoring them against the new diff is WP 2-08 (see Q-074).

import { appendAudit } from './audit.ts';
import type { Store } from './store.ts';

export interface SupersededTurn {
  turnId: string;
  generation: number;
  trigger: string;
  /** The head the turn was reviewing, for completing its Check Run. */
  headSha: string | null;
}

export type PushOutcome =
  | { outcome: 'no_session' }
  | { outcome: 'unchanged'; sessionId: string; generation: number }
  | {
      outcome: 'advanced';
      sessionId: string;
      generation: number;
      superseded: SupersededTurn[];
    };

export async function advanceGeneration(
  store: Store,
  orgId: string,
  input: {
    installationExternalId: number;
    repositoryExternalId: number;
    prNumber: number;
    headSha: string;
  },
): Promise<PushOutcome> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const session = await scope
      .selectFrom('pr_sessions')
      .innerJoin('installations', (join) =>
        join
          .onRef('installations.id', '=', 'pr_sessions.installation_id')
          .onRef('installations.org_id', '=', 'pr_sessions.org_id'),
      )
      .innerJoin('repositories', (join) =>
        join
          .onRef('repositories.id', '=', 'pr_sessions.repository_id')
          .onRef('repositories.org_id', '=', 'pr_sessions.org_id'),
      )
      .select([
        'pr_sessions.id as id',
        'pr_sessions.generation as generation',
        'pr_sessions.head_sha as head_sha',
      ])
      .where('installations.external_id', '=', String(input.installationExternalId))
      .where('repositories.external_id', '=', String(input.repositoryExternalId))
      .where('pr_sessions.pr_number', '=', input.prNumber)
      .executeTakeFirst();
    if (session === undefined) return { outcome: 'no_session' };
    if (session.head_sha === input.headSha) {
      return { outcome: 'unchanged', sessionId: session.id, generation: session.generation };
    }

    // Compare and swap on the generation: of two events that read the same row, only one moves it.
    const generation = session.generation + 1;
    const moved = await scope
      .update('pr_sessions', { generation, head_sha: input.headSha })
      .where('id', '=', session.id)
      .where('generation', '=', session.generation)
      .executeTakeFirst();
    if (moved.numUpdatedRows === 0n) {
      const now = await scope
        .selectFrom('pr_sessions')
        .select('generation')
        .where('id', '=', session.id)
        .executeTakeFirstOrThrow();
      return { outcome: 'unchanged', sessionId: session.id, generation: now.generation };
    }

    // Turns of older generations that have not finished are stale: they will never publish.
    const finishedAt = new Date();
    const stale = await scope
      .update('session_turns', {
        status: 'superseded',
        stop_reason: 'generation_moved',
        finished_at: finishedAt,
      })
      .where('session_id', '=', session.id)
      .where('generation', '<', generation)
      .where('status', 'in', ['queued', 'running'])
      .returning(['id', 'generation', 'trigger', 'config_snapshot'])
      .execute();
    const superseded = stale.map((row) => ({
      turnId: row.id,
      generation: row.generation,
      trigger: row.trigger,
      headSha: (row.config_snapshot as { head_sha?: string | null } | null)?.head_sha ?? null,
    }));
    await appendAudit(scope, {
      actorType: 'system',
      action: 'session.pushed',
      targetType: 'pr_session',
      targetId: session.id,
      before: { generation: session.generation, head_sha: session.head_sha },
      after: { generation, head_sha: input.headSha, superseded: superseded.length },
    });
    return { outcome: 'advanced', sessionId: session.id, generation, superseded };
  });
}
