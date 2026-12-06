// A short-lived App JWT from the stored, sealed private key (WP 1-16c, shared with WP 1-16d).
// The key is opened for each call and not kept; the master key's context binds it to this org.

import { type MasterKey, open, parseAppPrivateKey, signAppJwt } from '@jury-forge/crypto';
import { type GithubAppRecord, instanceOrgId, readAppSecret, type Store } from '@jury-forge/store';

export async function appJwt(
  store: Store,
  masterKey: MasterKey,
  app: GithubAppRecord,
  nowMs: number,
): Promise<string> {
  const orgId = await instanceOrgId(store);
  const sealed = await readAppSecret(store, 'github_app_private_key');
  const pem = open(masterKey, sealed, `${orgId}/github_app_private_key`).toString('utf8');
  return signAppJwt(parseAppPrivateKey(pem), app.appId, Math.floor(nowMs / 1000));
}
