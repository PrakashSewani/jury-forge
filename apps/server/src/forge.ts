// The instance's `ForgeAdapter` (WP 1-24): the GitHub implementation, wired to this App. Every request
// goes through the egress module under the one rule GitHub's API needs (a hosted rule: HTTPS, public
// addresses), the App's JWT is signed per mint from the sealed key (never kept), and installation tokens
// are cached by the adapter. `HTTPS_PROXY` applies as it does for every hosted call.

import type { ForgeAdapter } from '@jury-forge/contracts';
import type { MasterKey } from '@jury-forge/crypto';
import { createGithubForge, createInstallationTokens } from '@jury-forge/forge';
import { createEgress, type Egress, egressFetch } from '@jury-forge/gateway';
import { readGithubApp, type Store } from '@jury-forge/store';
import { appJwt } from './github-app-jwt.ts';
import { GITHUB_API, GITHUB_RULES } from './github-client.ts';

/** A diff may be large; a review's other calls are small. */
const FORGE_MAX_BYTES = 8 * 1024 * 1024;
const FORGE_TIMEOUT_MS = 30_000;

export interface ForgeDeps {
  store: Store;
  masterKey: MasterKey;
  proxyUrl?: string | null;
  /** Replaces the real egress and API base; tests point both at a fake GitHub. */
  egress?: Egress;
  apiBase?: string;
  now?: () => number;
}

/** The adapter, or null before the App exists. */
export async function createForge(deps: ForgeDeps): Promise<ForgeAdapter | null> {
  const app = await readGithubApp(deps.store);
  if (app === null) return null;
  const now = deps.now ?? Date.now;
  const egress =
    deps.egress ?? createEgress({ rules: GITHUB_RULES, proxyUrl: deps.proxyUrl ?? null });
  const fetchThroughEgress = egressFetch(egress, {
    timeoutMs: FORGE_TIMEOUT_MS,
    maxBytes: FORGE_MAX_BYTES,
  });
  const apiBase = deps.apiBase ?? app.apiBaseUrl ?? GITHUB_API;
  const tokens = createInstallationTokens({
    jwt: () => appJwt(deps.store, deps.masterKey, app, now()),
    fetch: fetchThroughEgress,
    apiBase,
    now,
  });
  return createGithubForge({ fetch: fetchThroughEgress, tokens, apiBase, now });
}
