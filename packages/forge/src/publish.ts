// Publishing a review exactly once (ADR-0024 section 7; job-pipeline.md, idempotency rule 5; WP 1-25).
// A review carries our own id as a hidden marker. Before posting, ask the host whether a review with
// that id is already there: a worker that posted and then crashed, or lost the answer, finds its own
// review on the retry and posts nothing more. One review per turn.

import type { ForgeAdapter, PublishedReview, PullRef, ReviewInput } from '@jury-forge/contracts';

export interface PublishOutcome {
  review: PublishedReview;
  /** True when the review was already on the pull request and nothing was posted. */
  alreadyPublished: boolean;
}

export async function publishReviewOnce(
  forge: ForgeAdapter,
  ref: PullRef,
  input: ReviewInput & { externalId: string },
): Promise<PublishOutcome> {
  if (input.externalId === '') throw new RangeError('A review needs an external id.');
  const existing = await forge.findReviewByExternalId(ref, input.externalId);
  if (existing !== null) return { review: existing, alreadyPublished: true };
  return { review: await forge.createReview(ref, input), alreadyPublished: false };
}
