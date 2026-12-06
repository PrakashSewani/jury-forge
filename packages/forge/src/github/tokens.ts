// Installation access tokens (technical-approach §3.7): minted with the App's JWT, cached until five
// minutes before they expire, one mint at a time per installation, and forgotten on demand when GitHub
// says one was revoked. A token is only ever returned to the adapter that uses it for one call; it is
// not logged or stored.

import { Octokit } from '@octokit/core';
import { toForgeError } from './errors.ts';

export const TOKEN_SKEW_MS = 5 * 60 * 1000;

export interface InstallationTokens {
  get(installationId: number): Promise<string>;
  /** Forgets this installation's token (GitHub refused it), so the next `get` mints another. */
  invalidate(installationId: number): void;
}

export interface TokenOptions {
  /** The App's JWT, signed fresh each time (they live ten minutes). */
  jwt: () => Promise<string>;
  fetch: typeof fetch;
  apiBase?: string;
  userAgent?: string;
  now?: () => number;
}

export function createInstallationTokens(options: TokenOptions): InstallationTokens {
  const now = options.now ?? Date.now;
  const cache = new Map<number, { token: string; expiresAt: number }>();
  const minting = new Map<number, Promise<string>>();
  const octokit = new Octokit({
    baseUrl: options.apiBase ?? 'https://api.github.com',
    userAgent: options.userAgent ?? 'jury-forge',
    request: { fetch: options.fetch },
  });

  async function mint(installationId: number): Promise<string> {
    try {
      const jwt = await options.jwt();
      const answer = await octokit.request(
        'POST /app/installations/{installation_id}/access_tokens',
        {
          installation_id: installationId,
          headers: { authorization: `Bearer ${jwt}` },
        },
      );
      const expiresAt = Date.parse(answer.data.expires_at);
      cache.set(installationId, {
        token: answer.data.token,
        expiresAt: Number.isNaN(expiresAt) ? now() + 55 * 60_000 : expiresAt,
      });
      return answer.data.token;
    } catch (error) {
      throw toForgeError(error, now());
    }
  }

  return {
    async get(installationId) {
      const cached = cache.get(installationId);
      if (cached !== undefined && cached.expiresAt - now() > TOKEN_SKEW_MS) return cached.token;
      const pending = minting.get(installationId);
      if (pending !== undefined) return pending;
      const started = mint(installationId).finally(() => minting.delete(installationId));
      minting.set(installationId, started);
      return started;
    },
    invalidate(installationId) {
      cache.delete(installationId);
    },
  };
}
