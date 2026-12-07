// What the Check Run and the progress comment say at each phase (review-progress-and-completion §1,
// §3, and §5; WP 1-27). Pure: the same phase and facts always give the same words, so a retry that
// updates the Check Run again changes nothing. The summary never prints a machine code: a failure uses
// the shared taxonomy and names the remedy. In the MVP a review's conclusion is `neutral` or
// `action_required`, never `failure`: the merge gate is v1.

import type { Fallback } from './router.ts';

export const CHECK_NAME = 'Jury Forge';
/** The Check Run action that asks for a review. Its identifier is `REVIEW_ACTION` in `webhook.ts`. */
export const REVIEW_ACTION_LABEL = 'PR review';
export const REVIEW_ACTION_DESCRIPTION = 'Review this pull request';
export const REVIEW_ACTION_IDENTIFIER = 'review';

export type CancelReason = 'label_removed' | 'pr_merged' | 'pr_pushed' | 'user';

export type CheckPhase =
  /** The trigger was accepted: the Check Run exists and a turn is queued. */
  | { phase: 'queued'; actor: string }
  | { phase: 'started' }
  | { phase: 'routed'; reviewers: readonly string[]; files: number | null }
  | { phase: 'running'; done: number; total: number; findings: number }
  | { phase: 'publishing' }
  | { phase: 'done'; blocking: number; advisory: number; findings: number; seconds: number }
  | { phase: 'fallback'; fallback: Fallback }
  /** `reason` is a `StepFailure` reason code or a stop reason; the words come from `failureText`. */
  | { phase: 'failed'; reason: string }
  | { phase: 'cancelled'; by: CancelReason; actor?: string };

export interface CheckRunView {
  status: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'neutral' | 'action_required' | 'cancelled';
  title: string;
  summary: string;
  /** Present only while a review can be requested (a queued check, and a finished one). */
  actions: { identifier: string; label: string; description: string }[];
}

const REQUEST_ACTION = {
  identifier: REVIEW_ACTION_IDENTIFIER,
  label: REVIEW_ACTION_LABEL,
  description: REVIEW_ACTION_DESCRIPTION,
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The remedy for a failure, in words. A code this product does not know gets the generic text. */
export function failureText(reason: string): { what: string; remedy: string } {
  const known: Record<string, { what: string; remedy: string }> = {
    provider_auth_failed: {
      what: 'The model provider refused the key.',
      remedy: 'Check the provider key on the Providers page, then request the review again.',
    },
    provider_rate_limited: {
      what: 'The model provider is limiting requests.',
      remedy: 'Wait a few minutes, then request the review again.',
    },
    provider_provider_unavailable: {
      what: 'The model provider could not be reached.',
      remedy:
        'Check the provider’s status and the instance’s network access, then request the review again.',
    },
    provider_timeout: {
      what: 'The model did not answer in time.',
      remedy: 'Request the review again; if it repeats, try a faster model.',
    },
    provider_provider_rejected: {
      what: 'The provider did not accept the request for this model.',
      remedy: 'Check the reviewer’s model on the Reviewer page, then request the review again.',
    },
    provider_egress_refused: {
      what: 'This instance’s network rules blocked the provider.',
      remedy: 'Allow the provider’s address in the instance’s egress settings.',
    },
    provider_finish_length: {
      what: 'The model ran out of room before it finished.',
      remedy:
        'Request the review again on a smaller change, or use a model with a larger output limit.',
    },
    provider_invalid_output: {
      what: 'The model’s answer could not be used.',
      remedy: 'Request the review again; if it repeats, try another model.',
    },
    provider_no_output: {
      what: 'The model did not return a usable answer.',
      remedy: 'Request the review again; if it repeats, try another model.',
    },
    provider_over_input_cap: {
      what: 'The change is larger than this model can read.',
      remedy: 'Split the pull request, or use a model with a larger context window.',
    },
    provider_queue_timeout: {
      what: 'The provider’s call limit kept the review waiting too long.',
      remedy: 'Request the review again in a few minutes.',
    },
    forge_unavailable: {
      what: 'GitHub could not be reached to read the pull request.',
      remedy: 'Request the review again in a few minutes.',
    },
    forge_access: {
      what: 'GitHub refused access to this pull request.',
      remedy:
        'Check that the GitHub App is installed on this repository with the permissions it needs, then request the review again.',
    },
    forge_rejected: {
      what: 'GitHub did not accept the request for this pull request.',
      remedy: 'Request the review again; if it repeats, open the session for details.',
    },
    pr_not_found: {
      what: 'The pull request could not be found.',
      remedy: 'It may have been deleted or the App may have lost access to the repository.',
    },
    pr_closed: {
      what: 'The pull request was closed before the review ran.',
      remedy: 'Reopen it and request the review again if you still want one.',
    },
    no_reviewer: {
      what: 'No reviewer could run for this review.',
      remedy:
        'Open the session to see why, fix it on the Reviewer page, then request the review again.',
    },
    plan_without_fetch: {
      what: 'The review could not read the pull request.',
      remedy: 'Request the review again.',
    },
    prompt_over_cap: {
      what: 'The change is larger than this model can read once the instructions are included.',
      remedy: 'Split the pull request, or use a model with a larger context window.',
    },
    nothing_to_review: {
      what: 'There was nothing in this pull request that could be reviewed.',
      remedy:
        'Generated, binary, and secret-bearing files are not read. If this is a mistake, open the session to see the list.',
    },
    unknown_reviewer_role: {
      what: 'This reviewer has no prompt this version knows.',
      remedy: 'Use a built-in reviewer, or update Jury Forge.',
    },
    prompt_without_plan: {
      what: 'The review could not read the pull request.',
      remedy: 'Request the review again.',
    },
    prompt_self_check: {
      what: 'The review could not safely assemble its request.',
      remedy: 'Request the review again; if it repeats, report it.',
    },
    prompt_drift: {
      what: 'The review request no longer matched what was planned.',
      remedy: 'Request the review again.',
    },
    ground_without_juror: {
      what: 'The review could not read the reviewer’s answer.',
      remedy: 'Request the review again.',
    },
    head_moved: {
      what: 'The pull request changed while the review ran.',
      remedy: 'Request the review again to review the new commits.',
    },
    publish_without_ground: {
      what: 'The review could not read what it had found.',
      remedy: 'Request the review again.',
    },
    reply_without_fetch: {
      what: 'The reply could not be answered.',
      remedy: 'Reply again to ask once more.',
    },
    stuck: {
      what: 'The review stopped responding.',
      remedy: 'Request the review again.',
    },
    verifier_unavailable: {
      what: 'The check that grounds findings could not run.',
      remedy: 'Request the review again; no unchecked findings were posted.',
    },
  };
  return (
    known[reason] ?? {
      what: 'The review could not finish.',
      remedy: 'Open the session for details, then request the review again.',
    }
  );
}

const FALLBACK_TEXT: Record<Fallback, string> = {
  no_bindings:
    'No reviewer is set up yet. Choose the reviewer’s model on the Reviewer page, then request the review again.',
  required_unavailable:
    'A required reviewer cannot run, so no review was started. Open the session to see which one and why, fix it on the Reviewer page, then request the review again.',
  none_runnable:
    'The reviewer cannot run, so no review was started. Open the session to see why (its model may need its capability check on the Reviewer page), then request the review again.',
};

const CANCEL_TEXT: Record<CancelReason, (actor?: string) => string> = {
  label_removed: () => 'Cancelled: the review label was removed.',
  pr_merged: () => 'Cancelled: the pull request was merged or closed.',
  pr_pushed: () =>
    'Stopped: a newer commit was pushed, so this review no longer matches the pull request.',
  user: (actor) => `Cancelled${actor === undefined ? '' : ` by ${actor}`}.`,
};

/** The Check Run for a phase (§1's table). */
export function checkRunView(phase: CheckPhase): CheckRunView {
  switch (phase.phase) {
    case 'queued':
      return {
        status: 'queued',
        title: 'Jury Forge: queued',
        summary: `Review requested by ${phase.actor} · mode: pr-review`,
        actions: [REQUEST_ACTION],
      };
    case 'started':
      return {
        status: 'in_progress',
        title: 'Jury Forge: reviewing',
        summary: 'Routing the jury…',
        actions: [],
      };
    case 'routed':
      return {
        status: 'in_progress',
        title: 'Jury Forge: reviewing',
        summary: `${plural(phase.reviewers.length, 'reviewer', 'reviewers')}: ${phase.reviewers.join(', ')}${
          phase.files === null ? '' : ` · ${plural(phase.files, 'file', 'files')}`
        }`,
        actions: [],
      };
    case 'running':
      return {
        status: 'in_progress',
        title: 'Jury Forge: reviewing',
        summary: `${phase.done} of ${plural(phase.total, 'reviewer', 'reviewers')} done · ${plural(phase.findings, 'finding', 'findings')} so far`,
        actions: [],
      };
    case 'publishing':
      return {
        status: 'in_progress',
        title: 'Jury Forge: publishing',
        summary: 'Grounding and posting the review…',
        actions: [],
      };
    case 'done':
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Jury Forge: review posted',
        summary: `${phase.blocking} blocking, ${phase.advisory} advisory · ${plural(phase.findings, 'finding', 'findings')} · ${phase.seconds} s`,
        actions: [REQUEST_ACTION],
      };
    case 'fallback':
      return {
        status: 'completed',
        conclusion: 'action_required',
        title: 'Jury Forge: configuration needed',
        summary: FALLBACK_TEXT[phase.fallback],
        actions: [REQUEST_ACTION],
      };
    case 'failed': {
      const f = failureText(phase.reason);
      return {
        status: 'completed',
        // A provider outage is not a finding about the code: neutral, not red (the gate is v1).
        conclusion: 'neutral',
        title: 'Jury Forge: review failed',
        summary: `${f.what} ${f.remedy}`,
        actions: [REQUEST_ACTION],
      };
    }
    case 'cancelled':
      return {
        status: 'completed',
        conclusion: 'cancelled',
        title: 'Jury Forge: cancelled',
        summary: CANCEL_TEXT[phase.by](phase.actor),
        actions: [],
      };
  }
}

// -- The progress comment (§3) --------------------------------------------------------------------

/** The hidden marker that lets the comment be found and edited, never re-posted. */
export function progressMarker(sessionId: string, generation: number): string {
  return `<!-- jury-forge-progress: ${sessionId}:${generation} -->`;
}

export interface ProgressLinks {
  /** The session view, built from the stored origin; null when there is no origin yet. */
  session: string | null;
  /** The review itself, once posted. */
  review?: string | null;
}

/**
 * The progress comment's body for a phase, or null when the phase does not change it (the comment
 * shows only start and completion: no "still working" edits).
 */
export function progressComment(
  sessionId: string,
  generation: number,
  phase: CheckPhase,
  links: ProgressLinks,
  startedAt?: string,
): string | null {
  const marker = progressMarker(sessionId, generation);
  const session = links.session === null ? '' : ` · Session detail: ${links.session}`;
  switch (phase.phase) {
    case 'queued':
    case 'started':
    case 'routed': {
      const reviewers =
        phase.phase === 'routed' ? ` · Reviewers: ${phase.reviewers.join(', ')}` : '';
      return `${marker}\n## Jury Forge is reviewing this PR\nMode: PR review${reviewers}${
        startedAt === undefined ? '' : `\nStarted: ${startedAt}`
      }${session}`;
    }
    case 'done':
      return `${marker}\n## Jury Forge review posted\n${phase.blocking} blocking, ${phase.advisory} advisory · ${plural(phase.findings, 'finding', 'findings')} · ${phase.seconds} s\n${
        links.review == null ? '' : `Read the review: ${links.review}`
      }${session}`.trimEnd();
    case 'fallback':
      return `${marker}\n## Jury Forge needs configuration\n${FALLBACK_TEXT[phase.fallback]}${session}`;
    case 'failed': {
      const f = failureText(phase.reason);
      return `${marker}\n## Jury Forge review failed\n${f.what} ${f.remedy}${session}`;
    }
    case 'cancelled':
      return `${marker}\n## Jury Forge review cancelled\n${CANCEL_TEXT[phase.by](phase.actor)}${session}`;
    case 'running':
    case 'publishing':
      return null;
  }
}
