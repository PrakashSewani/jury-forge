// GitHub's webhook signature (WP 1-16c; WP 1-23 builds ingest on it): `X-Hub-Signature-256` is
// `sha256=` and the hex HMAC-SHA256 of the raw request body under the App's webhook secret. The
// comparison is constant-time, and anything malformed is simply "not valid".

import { createHmac, timingSafeEqual } from 'node:crypto';

const HEADER = /^sha256=([0-9a-f]{64})$/;

export function webhookSignatureValid(
  secret: string | Buffer,
  rawBody: Buffer,
  header: string | undefined,
): boolean {
  if (header === undefined) return false;
  const match = HEADER.exec(header.trim().toLowerCase());
  if (match === null) return false;
  const given = Buffer.from(match[1] as string, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(given, expected);
}
