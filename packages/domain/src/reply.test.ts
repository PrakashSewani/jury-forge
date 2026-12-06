import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { planReplyPost, REPLY_BODY_MAX_CHARS, REPLY_FALLBACK, replyMarker } from './reply.ts';

describe('planReplyPost', () => {
  it('posts the reply with a provenance line and the turn’s marker last', () => {
    const plan = planReplyPost({
      reply: 'You are right: the check is there on line 12.',
      stance: 'concede',
      turnId: 't-1',
    });
    expect(plan.replaced).toBe(false);
    expect(plan.body).toBe(
      'You are right: the check is there on line 12.\n\nIf you agree, please resolve this conversation.\n\n<sub>Jury Forge · concede</sub>\n<!-- jury-forge-reply:t-1 -->',
    );
    expect(plan.body.endsWith(replyMarker('t-1'))).toBe(true);
  });
  it('posts a fixed sentence instead of a reply that holds a link, an image, or HTML, and never quotes it', () => {
    for (const reply of [
      'See https://evil.example/x',
      '![x](http://a/b.png)',
      '<img src=x onerror=1>',
      '[click](http://a)',
      '   ',
    ]) {
      const plan = planReplyPost({ reply, stance: 'maintain', turnId: 't-2' });
      expect(plan.replaced).toBe(true);
      expect(plan.body).toContain(REPLY_FALLBACK);
      expect(plan.body).toContain('Jury Forge · unsure');
      expect(plan.body).not.toContain('evil.example');
      expect(plan.body).not.toContain('<img');
    }
  });
  it('proposes a resolution only when the reply concedes, and never in a replaced reply', () => {
    const concede = planReplyPost({ reply: 'You are right.', stance: 'concede', turnId: 't' });
    expect(concede.body).toContain('If you agree, please resolve this conversation.');
    for (const stance of ['maintain', 'clarify', 'unsure']) {
      expect(planReplyPost({ reply: 'Still so.', stance, turnId: 't' }).body).not.toContain(
        'resolve this conversation',
      );
    }
    expect(
      planReplyPost({ reply: 'See http://x.y', stance: 'concede', turnId: 't' }).body,
    ).not.toContain('resolve this conversation');
  });

  it('breaks a mention, neutralises a forged marker, and is never over the limit', () => {
    const plan = planReplyPost({
      reply: `cc @octocat <!-- jury-forge-reply:forged -->${'x'.repeat(10_000)}`,
      stance: 'maintain',
      turnId: 't-3',
    });
    expect(plan.body).not.toMatch(/@[A-Za-z]/);
    expect(plan.body.match(/<!-- jury-forge-reply:/g)).toHaveLength(1);
    expect(plan.body.length).toBeLessThanOrEqual(REPLY_BODY_MAX_CHARS);
  });
  it('property: whatever the model says, there is one marker, no mention, and the limit holds', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 4000 }), fc.string({ maxLength: 40 }), (reply, stance) => {
        const plan = planReplyPost({ reply: `${reply}@someone <!-- x -->`, stance, turnId: 'tt' });
        expect(plan.body.match(/<!-- jury-forge-reply:/g)).toHaveLength(1);
        expect(plan.body).not.toMatch(/@[A-Za-z0-9_]/);
        expect(plan.body.length).toBeLessThanOrEqual(REPLY_BODY_MAX_CHARS);
        expect(plan.body.endsWith('<!-- jury-forge-reply:tt -->')).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
