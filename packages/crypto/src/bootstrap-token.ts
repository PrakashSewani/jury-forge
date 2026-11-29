// The bootstrap token (first-run-setup Stage 1; security.md "First-run"): 256 random bits, shown
// once as `jfs_` plus 43 base64url characters, and stored only as its SHA-256. The prefix lets a
// secret scanner or the log pipeline recognise the value.
//
// Hashing is not a password KDF on purpose: the input is 256 random bits, so a fast hash is enough,
// and the store compares the hashes in constant time.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const BOOTSTRAP_TOKEN_PREFIX = 'jfs_';
export const BOOTSTRAP_TOKEN_BYTES = 32;
/** Longer input is refused before hashing, so a body cannot make the server hash megabytes. */
export const BOOTSTRAP_TOKEN_MAX_INPUT = 256;

export interface NewBootstrapToken {
  /** The value to show the operator once. Never store or log it anywhere else. */
  token: string;
  /** SHA-256 of the token, the only form that is stored. */
  hash: Buffer;
}

export function generateBootstrapToken(
  random: (size: number) => Buffer = randomBytes,
): NewBootstrapToken {
  const bytes = random(BOOTSTRAP_TOKEN_BYTES);
  if (bytes.length !== BOOTSTRAP_TOKEN_BYTES) {
    throw new RangeError(`random() must return ${BOOTSTRAP_TOKEN_BYTES} bytes`);
  }
  const token = `${BOOTSTRAP_TOKEN_PREFIX}${bytes.toString('base64url')}`;
  return { token, hash: digest(token) };
}

/**
 * The hash to compare with the stored one. Surrounding whitespace is dropped, since a pasted token
 * often carries a newline. Returns null for input too long to be a token.
 */
export function hashBootstrapToken(value: string): Buffer | null {
  const trimmed = value.trim();
  if (trimmed.length > BOOTSTRAP_TOKEN_MAX_INPUT) return null;
  return digest(trimmed);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time comparison of two SHA-256 digests. Different lengths are simply unequal. */
export function sameTokenHash(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
