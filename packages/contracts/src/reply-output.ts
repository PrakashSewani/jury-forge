// What the agent returns when it answers a reply (agentic-review-sessions §4; WP 1-36): a stance and a short
// answer, nothing else. Strict like the juror's output: an unknown field is rejected, sizes are capped. The
// pipeline, not the model, posts it; the model cannot resolve a thread, approve, or ask for a tool.

import { z } from 'zod';

export const REPLY_STANCES = ['maintain', 'concede', 'clarify', 'unsure'] as const;
export type ReplyStance = (typeof REPLY_STANCES)[number];

/** A reply is a few sentences, not an essay. */
export const MAX_REPLY_CHARS = 1_500;

export const ReplyOutputSchema = z.strictObject({
  /** Where the agent stands after reading the reply. */
  stance: z.enum(REPLY_STANCES),
  reply: z.string().min(1).max(MAX_REPLY_CHARS),
});

export type ReplyOutput = z.infer<typeof ReplyOutputSchema>;
