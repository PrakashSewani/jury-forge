// The bootstrap token's two issuers (first-run-setup Stage 1; WP 1-15b):
// - `app` at start: before the owner claim, when no live, unexpired token exists, it issues one and
//   logs it once (owner decision 2026-11-29). The log line is the only copy: only the hash is
//   stored. It is written at `info` even when LOG_LEVEL is quieter, so it cannot be filtered away,
//   and the field is `setup_token` so a log pipeline can find it.
// - `main.js setup token` (`jury-forge setup token`): rotates. With host access it disables the
//   live token, issues a new one, audits `setup.token_rotated`, and prints the token to its own
//   stdout, the operator's terminal, not the container log.

import { generateBootstrapToken } from '@jury-forge/crypto';
import { BOOTSTRAP_TOKEN_TTL_MS } from '@jury-forge/domain';
import {
  createStore,
  InstanceClaimedError,
  issueBootstrapToken,
  type Store,
} from '@jury-forge/store';
import type { Logger } from 'pino';
import { EnvError, loadRoleEnv } from './env.ts';

export async function issueTokenAtStart(store: Store, logger: Logger): Promise<void> {
  const { token, hash } = generateBootstrapToken();
  let result: Awaited<ReturnType<typeof issueBootstrapToken>>;
  try {
    result = await issueBootstrapToken(store, {
      hash,
      ttlMs: BOOTSTRAP_TOKEN_TTL_MS,
      actor: { type: 'system', id: 'app_start' },
      reason: 'boot',
    });
  } catch (error) {
    if (error instanceof InstanceClaimedError) return;
    throw error;
  }
  const loud = logger.child({}, { level: 'info' });
  if (result.issued) {
    loud.info(
      { setup_token: token, expires_at: result.expiresAt.toISOString() },
      'setup token issued; it is shown only once. Open setup on http://127.0.0.1:8080 from the host',
    );
  } else {
    loud.info(
      { expires_at: result.expiresAt.toISOString() },
      'a setup token is live; run `jury-forge setup token` on the host for a new one',
    );
  }
}

const USAGE = 'usage: setup token\n';

export interface SetupCommandIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

/** `main.js setup token`: exit 0 with a new token, 1 on a closed or unreachable instance. */
export async function runSetup(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: SetupCommandIo = process,
): Promise<number> {
  if (argv.length !== 1 || argv[0] !== 'token') {
    io.stderr.write(USAGE);
    return 2;
  }
  let databaseUrl: string;
  try {
    databaseUrl = loadRoleEnv(env).databaseUrl;
  } catch (error) {
    if (error instanceof EnvError) {
      io.stderr.write(`setup token: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  const store = createStore({ databaseUrl, maxConnections: 1 });
  try {
    const { token, hash } = generateBootstrapToken();
    const result = await issueBootstrapToken(store, {
      hash,
      ttlMs: BOOTSTRAP_TOKEN_TTL_MS,
      actor: { type: 'host_cli', id: 'setup token' },
      reason: 'rotated',
    });
    io.stdout.write(
      `setup token: ${token}\nexpires: ${result.expiresAt.toISOString()}\n` +
        'The previous token no longer works. This token is not stored; copy it now.\n',
    );
    return 0;
  } catch (error) {
    if (error instanceof InstanceClaimedError) {
      io.stderr.write(
        'setup token: this instance has an owner, so setup is closed. Use `jury-forge create-admin --recover`.\n',
      );
      return 1;
    }
    // A connection error names the host, never the password (the URL is not printed).
    io.stderr.write(`setup token: failed: ${(error as Error).message}\n`);
    return 1;
  } finally {
    await store.destroy();
  }
}
