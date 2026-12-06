import { describe, expect, it } from 'vitest';
import { MAX_REPLY_CHARS, REPLY_STANCES, ReplyOutputSchema } from './reply-output.ts';

describe('the reply output schema', () => {
  it('takes a stance and a short reply, and nothing else', () => {
    for (const stance of REPLY_STANCES)
      expect(ReplyOutputSchema.safeParse({ stance, reply: 'Because.' }).success).toBe(true);
    expect([...REPLY_STANCES]).toEqual(['maintain', 'concede', 'clarify', 'unsure']);
  });
  it('rejects an unknown field, an unknown stance, an empty reply, and one that is too long', () => {
    expect(
      ReplyOutputSchema.safeParse({ stance: 'maintain', reply: 'x', resolve: true }).success,
    ).toBe(false);
    expect(ReplyOutputSchema.safeParse({ stance: 'agree', reply: 'x' }).success).toBe(false);
    expect(ReplyOutputSchema.safeParse({ stance: 'maintain', reply: '' }).success).toBe(false);
    expect(
      ReplyOutputSchema.safeParse({ stance: 'maintain', reply: 'x'.repeat(MAX_REPLY_CHARS + 1) })
        .success,
    ).toBe(false);
    expect(
      ReplyOutputSchema.safeParse({ stance: 'maintain', reply: 'x'.repeat(MAX_REPLY_CHARS) })
        .success,
    ).toBe(true);
    expect(ReplyOutputSchema.safeParse({ reply: 'x' }).success).toBe(false);
  });
});
