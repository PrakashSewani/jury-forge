// The last step of a review turn: publish (ADR-0033; ai-pipeline.md §11; WP 1-34). One comment review, never an
// approval, with the standing findings as inline comments (up to the fixed ceiling), the coverage as its first line,
// and compact provenance. Then the findings and the coverage manifest are recorded.
//
// It is safe to run twice. The review carries the turn's own id, and a retry that finds it already on the pull
// request posts nothing and records the same rows. If the pull request moved while the review ran, nothing is posted.
// If the host refuses the inline comments, the review is posted without them, with every finding in its body and
// a line saying so: never silently fewer findings, never a review lost to one bad line.

import { createHash } from 'node:crypto';
import {
  type ForgeAdapter,
  ForgeError,
  type ForgeRepo,
  type JobJson,
  type PublishedReview,
  type PublishRecorder,
  type RecordedFinding,
} from '@jury-forge/contracts';
import {
  type ManifestEntry,
  type PublishFinding,
  type PublishInput,
  planReviewPost,
  StepFailure,
} from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';

export const PUBLISH_STEP = 'publish';

export interface PublishTarget {
  repo: ForgeRepo;
  prNumber: number;
  reviewerName: string;
  /** The session view, from the stored origin; null when there is no origin yet. */
  sessionUrl: string | null;
}

export interface PublishStepDeps {
  /** The adapter paced by the installation's gate: every write takes a slot. */
  forge: ForgeAdapter;
  recorder: PublishRecorder;
  loadTarget: (turn: StepContext['turn']) => Promise<PublishTarget | null>;
}

interface FetchOutput {
  pr: { head_sha: string };
  instructions: { note: string | null };
  config: { note: string | null; values: { review?: { max_inline_comments?: number } } };
}
interface PlanOutput {
  manifest: (ManifestEntry & { state: string })[];
  coverage_line: string;
  clean_wording: 'no_issues_found' | 'no_issues_in_reviewed_files' | 'nothing_reviewed';
  coverage: { partial: boolean };
}
interface JurorOutput {
  summary: string;
  prompt_sha256: string;
}
interface GroundOutput {
  grounded: GroundedRow[];
  suppressed: { path: string; line: number; title: string; reason: string }[];
}
interface GroundedRow {
  index: number;
  fingerprint: string;
  anchor_hash: string;
  path: string;
  line: number;
  start_line: number | null;
  severity: PublishFinding['severity'];
  category: string;
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  suggestion: { description: string; patch: string } | null;
}

const toFinding = (g: GroundedRow): PublishFinding => ({
  index: g.index,
  fingerprint: g.fingerprint,
  path: g.path,
  line: g.line,
  startLine: g.start_line,
  severity: g.severity,
  category: g.category,
  title: g.title,
  body: g.body,
  evidence: g.evidence,
  confidence: g.confidence,
  suggestion: g.suggestion,
});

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

export function createPublishStep(deps: PublishStepDeps): TurnStep {
  return {
    name: PUBLISH_STEP,
    input: (context) => {
      const ground = context.outputs.get('ground') as { counts?: unknown } | undefined;
      const juror = context.outputs.get('juror') as { prompt_sha256?: string } | undefined;
      return {
        turn_id: context.turn.turnId,
        prompt_sha256: juror?.prompt_sha256 ?? null,
        ground: (ground?.counts ?? null) as JobJson,
      };
    },
    async run(_input, context): Promise<StepResult> {
      const fetched = context.outputs.get('fetch') as FetchOutput | undefined;
      const plan = context.outputs.get('plan') as PlanOutput | undefined;
      const juror = context.outputs.get('juror') as JurorOutput | undefined;
      const ground = context.outputs.get('ground') as GroundOutput | undefined;
      const prompt = context.outputs.get('prompt') as
        | { reviewer?: { version_id: string } }
        | undefined;
      if (!fetched || !plan || !juror || !ground || !prompt?.reviewer) {
        throw new StepFailure('terminal', 'publish_without_ground');
      }
      const target = await deps.loadTarget(context.turn);
      if (target === null) throw new StepFailure('terminal', 'pr_not_found');
      const ref = { repo: target.repo, number: target.prNumber };

      try {
        // Nothing is posted about commits that are no longer the pull request's.
        const pull = await deps.forge.getPullRequest(ref);
        if (pull.state !== 'open') throw new StepFailure('terminal', 'pr_closed');
        if (pull.headSha !== fetched.pr.head_sha) throw new StepFailure('terminal', 'head_moved');

        const findings = ground.grounded.map(toFinding);
        const cap = fetched.config.values.review?.max_inline_comments;
        const base: PublishInput = {
          findings,
          suppressed: ground.suppressed,
          coverage: {
            line: plan.coverage_line,
            partial: plan.coverage.partial,
            wording: plan.clean_wording,
            notReviewed: plan.manifest.filter(
              (e) => e.state === 'summarised' || e.state === 'skipped',
            ),
          },
          rulesNote: fetched.instructions.note,
          configNote: fetched.config.note,
          summary: juror.summary,
          reviewerName: target.reviewerName,
          maxInline: cap ?? null,
          sessionUrl: target.sessionUrl,
          promptShort: juror.prompt_sha256.slice(0, 8),
        };
        const externalId = `turn:${context.turn.turnId}`;
        let reviewPlan = planReviewPost(base);
        let degraded = false;
        let published: { review: PublishedReview; alreadyPublished: boolean };
        const post = async (p: ReturnType<typeof planReviewPost>) => {
          const existing = await deps.forge.findReviewByExternalId(ref, externalId);
          if (existing !== null) return { review: existing, alreadyPublished: true };
          const review = await deps.forge.createReview(ref, {
            headSha: fetched.pr.head_sha,
            body: p.body,
            comments: p.comments.map(({ fingerprint: _fp, ...c }) => c),
            externalId,
          });
          return { review, alreadyPublished: false };
        };
        try {
          published = await post(reviewPlan);
        } catch (error) {
          // The host refuses the whole review when one inline comment is not on a line it accepts. The review
          // goes out without inline comments and says why, with every finding in the body.
          if (
            !(error instanceof ForgeError) ||
            error.code !== 'validation' ||
            reviewPlan.comments.length === 0
          )
            throw error;
          degraded = true;
          reviewPlan = planReviewPost({
            ...base,
            maxInline: 0,
            postNote:
              'GitHub did not accept the inline comments, so every finding is listed above instead.',
          });
          published = await post(reviewPlan);
        }

        // The ids of the inline comments, in the order they were sent.
        const ids = published.review.commentIds;
        const byFingerprint = new Map<string, number>();
        if (ids.length === reviewPlan.comments.length) {
          for (const [i, c] of reviewPlan.comments.entries()) {
            byFingerprint.set(c.fingerprint, ids[i] as number);
          }
        }
        const recorded: RecordedFinding[] = ground.grounded.map((g) => ({
          fingerprint: g.fingerprint,
          anchorHash: g.anchor_hash,
          path: g.path,
          line: g.line,
          startLine: g.start_line,
          severity: g.severity,
          category: g.category,
          title: g.title,
          body: g.body,
          evidence: g.evidence,
          confidence: g.confidence,
          commentId: byFingerprint.get(g.fingerprint) ?? null,
        }));
        await deps.recorder.record(context.turn.orgId, {
          turnId: context.turn.turnId,
          sessionId: context.turn.sessionId,
          reviewerVersionId: prompt.reviewer.version_id,
          findings: recorded,
          manifest: plan.manifest.map((e) => ({
            path: e.path,
            state: e.state,
            reason: e.reason,
            language: e.language,
            additions: e.additions,
            deletions: e.deletions,
            tokens: e.tokens,
          })),
        });

        return {
          output: {
            review: { id: published.review.id, url: published.review.url },
            already_published: published.alreadyPublished,
            degraded,
            comments: reviewPlan.comments.map((c) => ({
              fingerprint: c.fingerprint,
              comment_id: byFingerprint.get(c.fingerprint) ?? null,
              path: c.path,
              line: c.line,
            })),
            counts: {
              findings: findings.length,
              inline: reviewPlan.comments.length,
              overflow: reviewPlan.overflow.length,
              suppressed: ground.suppressed.length,
              blocking: reviewPlan.blocking,
              advisory: reviewPlan.advisory,
            },
            body_sha256: createHash('sha256').update(reviewPlan.body).digest('hex'),
          },
        };
      } catch (error) {
        throw asFailure(error);
      }
    },
  };
}
