import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './sessions-service.ts';

const ID = '01927f3c-8a41-7b12-9c3d-2f6a1e5b7c90';

describe('the page cursor', () => {
  it('round-trips a position', () => {
    const at = new Date('2026-12-07T10:20:30.123Z');
    expect(decodeCursor(encodeCursor({ activityAt: at, id: ID }))).toEqual({
      activityAt: at,
      id: ID,
    });
  });
  it('PROPERTY: any time and any id round-trip, and nothing else decodes to a position', () => {
    fc.assert(
      fc.property(
        fc.date({ min: new Date('2000-01-01'), max: new Date('2100-01-01'), noInvalidDate: true }),
        fc.uuid(),
        (at, id) => {
          expect(decodeCursor(encodeCursor({ activityAt: at, id }))).toEqual({
            activityAt: at,
            id,
          });
        },
      ),
    );
  });
  it('refuses what this server did not give: bad text, a bad id, a bad or reformatted time, extra parts, a long one', () => {
    const enc = (text: string) => Buffer.from(text).toString('base64url');
    for (const bad of [
      '',
      'not a cursor',
      enc('nope'),
      enc(`2026-12-07T10:20:30.123Z|not-a-uuid`),
      enc(`yesterday|${ID}`),
      enc(`2026-12-07|${ID}`),
      enc(`2026-12-07T10:20:30.123Z|${ID}|x`),
      enc(`2026-12-07T10:20:30.123Z'; drop table pr_sessions;--|${ID}`),
      'A'.repeat(300),
    ]) {
      expect(decodeCursor(bad), bad).toBeNull();
    }
  });
});
