import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { webhookSignatureValid } from './webhook-signature.ts';

// GitHub's documented example ("Validating webhook deliveries", testing the signature):
// secret "It's a Secret to Everybody", payload "Hello, World!".
const SECRET = "It's a Secret to Everybody";
const BODY = Buffer.from('Hello, World!');
const DOCUMENTED = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

describe('webhookSignatureValid', () => {
  it("accepts GitHub's documented example", () => {
    expect(webhookSignatureValid(SECRET, BODY, DOCUMENTED)).toBe(true);
  });

  it('accepts upper-case hex and surrounding space', () => {
    expect(webhookSignatureValid(SECRET, BODY, ` ${DOCUMENTED.toUpperCase()} `)).toBe(true);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['sha1 only', 'sha1=0123456789abcdef0123456789abcdef01234567'],
    ['short', 'sha256=757107ea'],
    ['not hex', `sha256=${'z'.repeat(64)}`],
    ['another body', `sha256=${createHmac('sha256', SECRET).update('other').digest('hex')}`],
    ['another secret', `sha256=${createHmac('sha256', 'nope').update(BODY).digest('hex')}`],
  ])('refuses a %s signature', (_name, header) => {
    expect(webhookSignatureValid(SECRET, BODY, header)).toBe(false);
  });
});
