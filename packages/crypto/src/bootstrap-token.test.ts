import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_TOKEN_MAX_INPUT,
  generateBootstrapToken,
  hashBootstrapToken,
  sameTokenHash,
} from './bootstrap-token.ts';

describe('bootstrap token', () => {
  it('is jfs_ plus 256 random bits in base64url, and stores only its SHA-256', () => {
    const { token, hash } = generateBootstrapToken();
    expect(token).toMatch(/^jfs_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token.slice(4), 'base64url')).toHaveLength(32);
    expect(hash).toEqual(createHash('sha256').update(token).digest());
    expect(generateBootstrapToken().token).not.toBe(token);
  });

  it('refuses a random source that returns the wrong length', () => {
    expect(() => generateBootstrapToken(() => Buffer.alloc(16))).toThrow(RangeError);
  });

  it('hashes a pasted token the same with surrounding whitespace', () => {
    const { token, hash } = generateBootstrapToken(() => Buffer.alloc(32, 7));
    expect(hashBootstrapToken(`  ${token}\n`)).toEqual(hash);
    expect(hashBootstrapToken(`${token}x`)).not.toEqual(hash);
  });

  it('refuses input too long to be a token without hashing it', () => {
    expect(hashBootstrapToken('a'.repeat(BOOTSTRAP_TOKEN_MAX_INPUT))).toBeInstanceOf(Buffer);
    expect(hashBootstrapToken('a'.repeat(BOOTSTRAP_TOKEN_MAX_INPUT + 1))).toBeNull();
  });

  it('compares digests, and different lengths are unequal rather than an error', () => {
    const a = Buffer.alloc(32, 1);
    expect(sameTokenHash(a, Buffer.alloc(32, 1))).toBe(true);
    expect(sameTokenHash(a, Buffer.alloc(32, 2))).toBe(false);
    expect(sameTokenHash(a, Buffer.alloc(31, 1))).toBe(false);
  });
});
