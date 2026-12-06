// The fifth step of a review turn: ground (ai-pipeline.md §2 and §8; ADR-0024 section 4; WP 1-33). Code
// checks every finding the juror proposed against the diff, gives each its identity, merges repeats, and
// holds back what this pull request has already had a verdict on. A finding that does not ground is
// dropped with a reason and is never posted: the model proposes, code decides.
//
// Nothing here calls a model or a host. The checks run on the stored diff (the lines a comment can
// land on are exactly the lines the diff shows), and the only lookup is for fingerprints a human has already
// dismissed on this pull request.

import type { DiffStore, JobJson } from '@jury-forge/contracts';
import {
  type GroundFile,
  groundFileOf,
  groundFinding,
  mergeByFingerprint,
  type Proposed,
  StepFailure,
  splitDiff,
} from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const GROUND_STEP = 'ground';

export interface GroundStepDeps {
  diffs: DiffStore;
  /** The repository the turn is about, for the fingerprints; null when the session is gone. */
  loadScope: (turn: StepContext['turn']) => Promise<{ repositoryId: string } | null>;
  /** Which of these fingerprints this pull request already has a verdict on. */
  suppressed: (
    turn: StepContext['turn'],
    fingerprints: readonly string[],
  ) => Promise<ReadonlyMap<string, 'dismissed' | 'wrong'>>;
}

interface FetchOutput {
  diff: { status: string; artefact_id?: string };
}
interface PlanOutput {
  order: string[];
  reviewable: boolean;
}
interface JurorOutput {
  findings: (Proposed & { index: number })[];
  prompt_sha256: string;
}

export function createGroundStep(deps: GroundStepDeps): TurnStep {
  return {
    name: GROUND_STEP,
    input: (context) => {
      const juror = context.outputs.get('juror') as
        | { prompt_sha256?: string; findings?: unknown[] }
        | undefined;
      return {
        turn_id: context.turn.turnId,
        prompt_sha256: juror?.prompt_sha256 ?? null,
        proposed: juror?.findings?.length ?? null,
      };
    },
    async run(_input, context): Promise<StepResult> {
      const fetched = context.outputs.get('fetch') as FetchOutput | undefined;
      const plan = context.outputs.get('plan') as PlanOutput | undefined;
      const juror = context.outputs.get('juror') as JurorOutput | undefined;
      if (fetched === undefined || plan === undefined || juror === undefined) {
        throw new StepFailure('terminal', 'ground_without_juror');
      }
      const scope = await deps.loadScope(context.turn);
      if (scope === null) throw new StepFailure('terminal', 'pr_not_found');
      if (fetched.diff.artefact_id === undefined)
        throw new StepFailure('terminal', 'nothing_to_review');
      const bytes = await deps.diffs.get(context.turn.orgId, fetched.diff.artefact_id);
      if (bytes === null) throw new StepFailure('terminal', 'nothing_to_review');

      // The files the reviewer was shown, and only those: a finding about any other file is not grounded.
      const reviewed = new Set(plan.order);
      const files = new Map<string, GroundFile>();
      for (const patch of splitDiff(new TextDecoder().decode(bytes))) {
        if (reviewed.has(patch.path)) files.set(patch.path, groundFileOf(patch.patch));
      }

      const dropped: { index: number; file: string; reason: string }[] = [];
      const grounded = [];
      for (const proposed of juror.findings) {
        const result = groundFinding(proposed, files, scope.repositoryId);
        if (result.ok) grounded.push(result.finding);
        else
          dropped.push({
            index: proposed.index,
            file: proposed.file.slice(0, 200),
            reason: result.reason,
          });
      }
      const { kept, merged } = mergeByFingerprint(grounded);

      const known = await deps.suppressed(
        context.turn,
        kept.map((f) => f.fingerprint),
      );
      const suppressed = kept.filter((f) => known.has(f.fingerprint));
      const standing = kept.filter((f) => !known.has(f.fingerprint));

      const row = (f: (typeof kept)[number]) => ({
        index: f.index,
        fingerprint: f.fingerprint,
        anchor_hash: f.anchorHash,
        path: f.path,
        line: f.line,
        start_line: f.startLine,
        severity: f.severity,
        category: f.category,
        title: f.title,
        body: f.body,
        evidence: f.evidence,
        confidence: f.confidence,
        suggestion: f.suggestion,
        relocated_from: f.relocatedFrom,
        range_trimmed: f.rangeTrimmed,
        suggestion_dropped: f.suggestionDropped,
      });
      return {
        output: {
          grounded: standing.map(row),
          suppressed: suppressed.map((f) => ({
            index: f.index,
            fingerprint: f.fingerprint,
            path: f.path,
            line: f.line,
            title: f.title,
            reason: known.get(f.fingerprint) as 'dismissed' | 'wrong',
          })),
          dropped,
          merged,
          counts: {
            proposed: juror.findings.length,
            grounded: standing.length,
            suppressed: suppressed.length,
            dropped: dropped.length,
            merged: merged.length,
          },
        } satisfies Record<string, JobJson>,
      };
    },
  };
}
