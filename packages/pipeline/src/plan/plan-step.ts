// The second step of a review turn: plan (ADR-0025 section 2; large-pr-handling.md; WP 1-30). From what
// `fetch` read, decide deterministically what the reviewer will read and what it will not, and record the
// coverage manifest with the turn. No model chooses; the budget is the model's input cap less the fixed
// prompt and the instruction files. Nothing is silently dropped: every changed file is in the manifest.
//
// The step does not stop a turn that read nothing. It says so (`reviewable: false`, wording
// `nothing_reviewed`) and the turn's later steps and the publish step honour that, because a review of
// nothing must never be reported as a clean one.

import type { DiffStore, JobJson } from '@jury-forge/contracts';
import {
  cleanWording,
  coverageLine,
  coverageOf,
  type Plan,
  planReview,
  StepFailure,
  splitDiff,
  unavailablePlan,
} from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const PLAN_STEP = 'plan';
/** Tokens held back for the system prompt, the pull request's title and description, and the schema. */
export const PROMPT_OVERHEAD_TOKENS = 3_000;

export interface PlanBudget {
  /** The smallest input cap among the reviewers that will run (Q-031). */
  inputCapTokens: number;
  /** The repository's own language, for ordering; null when unknown. */
  repoLanguage: string | null;
}

export interface PlanStepDeps {
  diffs: DiffStore;
  /** The budget for this turn; null when no reviewer can run (the router said so, or the turn is gone). */
  loadBudget: (turn: StepContext['turn']) => Promise<PlanBudget | null>;
}

/** The parts of the fetch step's output this step reads. */
interface FetchOutput {
  pr: { changed_files: number };
  diff:
    | { status: 'stored'; artefact_id: string; files: string[] }
    | { status: 'over_cap'; files: string[] }
    | { status: 'too_large' };
  instructions: { files: { tokens: number }[] };
}

export function createPlanStep(deps: PlanStepDeps): TurnStep {
  return {
    name: PLAN_STEP,
    // The fetch step's stored diff identifies the input: a different diff is a different plan.
    input: (context) => {
      const fetched = context.outputs.get('fetch') as { diff?: { sha256?: string } } | undefined;
      return { turn_id: context.turn.turnId, diff_sha256: fetched?.diff?.sha256 ?? null };
    },
    async run(_input, context): Promise<StepResult> {
      const fetched = context.outputs.get('fetch') as FetchOutput | undefined;
      if (fetched === undefined) throw new StepFailure('terminal', 'plan_without_fetch');
      const budget = await deps.loadBudget(context.turn);
      if (budget === null) throw new StepFailure('terminal', 'no_reviewer');

      const instructionTokens = fetched.instructions.files.reduce((n, f) => n + f.tokens, 0);
      const budgetTokens = Math.max(
        0,
        budget.inputCapTokens - PROMPT_OVERHEAD_TOKENS - instructionTokens,
      );

      let plan: Plan;
      let incomplete: { changed_files: number } | null = null;
      if (fetched.diff.status === 'stored') {
        const bytes = await deps.diffs.get(context.turn.orgId, fetched.diff.artefact_id);
        // The stored diff has expired or been purged: nothing can be read, and the files are listed.
        if (bytes === null) plan = unavailablePlan(fetched.diff.files, budgetTokens);
        else {
          plan = planReview({
            patches: splitDiff(new TextDecoder().decode(bytes)),
            budgetTokens,
            repoLanguage: budget.repoLanguage,
          });
        }
      } else if (fetched.diff.status === 'over_cap') {
        plan = unavailablePlan(fetched.diff.files, budgetTokens);
      } else {
        // The host gave no diff at all: the files are not even known, only how many there are.
        plan = unavailablePlan([], budgetTokens);
        incomplete = { changed_files: fetched.pr.changed_files };
      }

      const coverage = coverageOf(plan.manifest);
      const line =
        incomplete === null
          ? coverageLine(plan.manifest)
          : `Nothing was reviewed: GitHub would not give the ${incomplete.changed_files} changed files of this pull request.`;
      return {
        output: {
          manifest: plan.manifest.map((e) => ({ ...e })),
          order: plan.order,
          languages: plan.languages,
          budget_tokens: plan.budgetTokens,
          fitted_tokens: plan.fittedTokens,
          coverage: { ...coverage },
          coverage_line: line,
          // The first line of a partial review, or null when the review is whole.
          partial_note: coverage.partial || incomplete !== null ? line : null,
          clean_wording: cleanWording(plan.manifest),
          reviewable: plan.order.length > 0,
          incomplete,
        } satisfies Record<string, JobJson>,
      };
    },
  };
}
