import { describe, expect, it } from 'vitest';
import {
  FEEDBACK_VERDICTS,
  FeedbackRequestSchema,
  MAX_FEEDBACK_REASON_CHARS,
} from './finding-feedback.ts';

describe('FeedbackRequestSchema', () => {
  it('takes each verdict, with or without a reason', () => {
    for (const verdict of FEEDBACK_VERDICTS) {
      expect(FeedbackRequestSchema.parse({ verdict })).toEqual({ verdict });
      expect(FeedbackRequestSchema.parse({ verdict, reason: ' because ' })).toEqual({
        verdict,
        reason: 'because',
      });
    }
  });
  it('treats an empty or blank reason as none', () => {
    expect(FeedbackRequestSchema.parse({ verdict: 'wrong', reason: '' })).toEqual({
      verdict: 'wrong',
    });
    expect(FeedbackRequestSchema.parse({ verdict: 'wrong', reason: '   ' })).toEqual({
      verdict: 'wrong',
    });
  });
  it('refuses an unknown verdict, a missing one, and a reason over the limit', () => {
    expect(FeedbackRequestSchema.safeParse({ verdict: 'resolved' }).success).toBe(false);
    expect(FeedbackRequestSchema.safeParse({}).success).toBe(false);
    expect(
      FeedbackRequestSchema.safeParse({
        verdict: 'wrong',
        reason: 'x'.repeat(MAX_FEEDBACK_REASON_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(
      FeedbackRequestSchema.safeParse({
        verdict: 'wrong',
        reason: 'x'.repeat(MAX_FEEDBACK_REASON_CHARS),
      }).success,
    ).toBe(true);
    expect(FeedbackRequestSchema.safeParse({ verdict: 5 }).success).toBe(false);
  });
  it('ignores a field it does not know, such as the CSRF token', () => {
    expect(
      FeedbackRequestSchema.parse({ verdict: 'helpful', csrf: 'tok', status: 'resolved' }),
    ).toEqual({ verdict: 'helpful' });
  });
});
