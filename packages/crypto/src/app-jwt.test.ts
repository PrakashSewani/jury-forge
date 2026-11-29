import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  APP_JWT_BACKDATE_S,
  APP_JWT_LIFETIME_S,
  AppKeyError,
  parseAppPrivateKey,
  signAppJwt,
} from './app-jwt.ts';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs1 = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const pkcs8 = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

describe('App JWT', () => {
  it('signs RS256 over iat (backdated), exp within 10 minutes, and iss', () => {
    const now = 1_800_000_000;
    const jwt = signAppJwt(parseAppPrivateKey(pkcs1), 123456, now);
    const [header, payload, signature] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims).toEqual({
      iat: now - APP_JWT_BACKDATE_S,
      exp: now + APP_JWT_LIFETIME_S,
      iss: '123456',
    });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(rsa.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  it('accepts PKCS#8 too', () => {
    expect(() => signAppJwt(parseAppPrivateKey(pkcs8), 1, 0)).not.toThrow();
  });

  it('refuses a bad app id', () => {
    const key = parseAppPrivateKey(pkcs1);
    expect(() => signAppJwt(key, 0, 0)).toThrow(RangeError);
    expect(() => signAppJwt(key, 1.5, 0)).toThrow(RangeError);
  });

  it('refuses text that is not a key, a non-RSA key, and a short RSA key', () => {
    expect(() => parseAppPrivateKey('not a key')).toThrow(AppKeyError);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() => parseAppPrivateKey(ec)).toThrow(/not an RSA key/);
    const short = generateKeyPairSync('rsa', { modulusLength: 1024 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString();
    expect(() => parseAppPrivateKey(short)).toThrow(/2048/);
  });
});
