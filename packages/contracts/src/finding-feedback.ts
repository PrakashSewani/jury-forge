// A person's verdict on a finding (ai-pipeline.md §15; WP 1-38): one click, with an optional reason. It is a
// signal, not a decision: `wrong` keeps the finding from being raised again at the same anchor on the same
// pull request, and nothing here changes a finding's status or resolves a thread.

import { z } from 'zod';

export const FEEDBACK_VERDICTS = ['helpful', 'wrong', 'fixed', 'duplicate'] as const;
export type FeedbackVerdict = (typeof FEEDBACK_VERDICTS)[number];

export const MAX_FEEDBACK_REASON_CHARS = 500;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** The body of `POST /api/v1/findings/:id/feedback` (the CSRF field is read before this and ignored here). */
export const FeedbackRequestSchema = z.object({
  verdict: z.enum(FEEDBACK_VERDICTS),
  reason: z.preprocess(
    emptyToUndefined,
    z.string().trim().max(MAX_FEEDBACK_REASON_CHARS).optional(),
  ),
});
export type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;
