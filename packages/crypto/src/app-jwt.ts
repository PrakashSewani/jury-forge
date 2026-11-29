// The GitHub App JWT (technical-approach §3.7, §3.9: `node:crypto` only; WP 1-16a). GitHub signs
// App requests with RS256 over `{ iat, exp, iss }`, where `exp` is at most 10 minutes after `iat`.
// `iat` is backdated 60 s against clock skew, as GitHub recommends. The private key is parsed once
// into a KeyObject, so the PEM text does not linger in more places than it must.

import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';

export class AppKeyError extends Error {
  override name = 'AppKeyError';
}

/** Parses an App private key (PKCS#1 or PKCS#8 PEM). RSA of at least 2048 bits only. */
export function parseAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new AppKeyError('The private key is not a PEM private key.');
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new AppKeyError('The private key is not an RSA key; GitHub App keys are RSA.');
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 2048) throw new AppKeyError('The RSA key is shorter than 2048 bits.');
  return key;
}

export const APP_JWT_LIFETIME_S = 9 * 60;
export const APP_JWT_BACKDATE_S = 60;

export function signAppJwt(key: KeyObject, appId: number, nowSeconds: number): string {
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new RangeError('appId must be positive');
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const iat = Math.floor(nowSeconds) - APP_JWT_BACKDATE_S;
  const payload = base64url(
    JSON.stringify({ iat, exp: iat + APP_JWT_BACKDATE_S + APP_JWT_LIFETIME_S, iss: String(appId) }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(key).toString('base64url')}`;
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}
