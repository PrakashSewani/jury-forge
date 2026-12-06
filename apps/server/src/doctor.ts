// `main.js doctor` (jury-forge doctor, inside the stack; operations.md §7; first-run-setup Stage 0
// and acceptance criterion 2; WP 1-17b). The host script (`deploy/jury-forge doctor`) checks what the
// host can see and runs this inside the `app` container for the rest: the environment, the database,
// the migrations, the queue and its worker pools, the master key probe, the origin, and GitHub as
// the stack reaches it.
//
// Every finding is `ok`, `warn`, or `FAIL`, with a remedy for a warning or failure and no stack
// trace. The exit code is 1 when anything failed. Messages name variables, ids, and counts, never
// a secret value. Nothing here writes: it reads the same state the app does.
//
// Not run: org-side blockers (IP allowlist, SAML, OAuth app restrictions) need an org member's token,
// and the `ask` refusals are only logged, not stored, so neither is checked here.

import { isIP } from 'node:net';
import {
  appSettingsUrl,
  callbackUrl,
  catalogFreshness,
  checkFrontHookConfig,
  nextSetupStep,
  type Origin,
  parseOrigin,
  webhookUrl,
} from '@jury-forge/domain';
import { classifyAddress, type Resolve, resolveWithSystem } from '@jury-forge/gateway';
import {
  checkReadiness,
  createStore,
  listProviders,
  OVERDUE_AFTER_SECONDS,
  POOL_SILENT_AFTER_SECONDS,
  readActiveInstallation,
  readGithubApp,
  readKeyProbe,
  readOriginSetting,
  readPendingOriginMove,
  readQueueStatus,
  readSetupStartedAt,
  readSetupState,
  readWebhookCheck,
  type Store,
} from '@jury-forge/store';
import { checkOriginDns, createDnsLookup, type DnsLookup } from './dns-check.ts';
import { EnvError, type EnvFiles, loadRoleEnv, type RoleEnv } from './env.ts';
import { appJwt } from './github-app-jwt.ts';
import {
  createGithubTransport,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getAppInstallation,
  getAuthenticatedApp,
  getHookConfig,
} from './github-client.ts';
import { masterKeyReadiness } from './master-key-check.ts';
import { OriginService } from './origin-service.ts';
import { createTlsProbe, type TlsProbe } from './tls-probe.ts';

export type DoctorLevel = 'ok' | 'warn' | 'fail';

export interface Finding {
  check: string;
  level: DoctorLevel;
  detail: string;
  /** The remedy, for a warning or failure. */
  fix?: string;
}

/** Setup left unfinished this long is reported (first-run-setup, "Setup abandoned mid-way"). */
export const SETUP_STALE_DAYS = 7;

export interface DoctorDeps {
  files?: EnvFiles;
  github?: GithubTransport;
  dns?: DnsLookup;
  tlsProbe?: TlsProbe;
  /** Resolves a `local` provider's host again, to compare it with the pinned addresses. */
  resolve?: Resolve;
  now?: () => number;
}

class Findings {
  readonly list: Finding[] = [];
  ok(check: string, detail: string): void {
    this.list.push({ check, level: 'ok', detail });
  }
  warn(check: string, detail: string, fix: string): void {
    this.list.push({ check, level: 'warn', detail, fix });
  }
  fail(check: string, detail: string, fix: string): void {
    this.list.push({ check, level: 'fail', detail, fix });
  }
}

/** Runs every check. Opens one store and closes it; returns early only when nothing can be read. */
export async function runDoctor(
  env: Readonly<Record<string, string | undefined>>,
  deps: DoctorDeps = {},
): Promise<Finding[]> {
  const out = new Findings();
  let roleEnv: RoleEnv;
  try {
    roleEnv = loadRoleEnv(env, deps.files);
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    out.fail(
      'config',
      error.message,
      'fix the variables named (operations.md §3); secrets are files named by *_FILE variables',
    );
    return out.list;
  }
  checkConfig(out, roleEnv);

  const store = createStore({ databaseUrl: roleEnv.databaseUrl, maxConnections: 2 });
  try {
    if (!(await checkDatabase(out, store))) return out.list;
    await checkMasterKey(out, store, roleEnv);
    await checkQueue(out, store);
    const origin = await checkOrigin(out, store, roleEnv, deps);
    await checkGithub(out, store, roleEnv, origin, deps);
    await checkProviders(out, store, deps);
    await checkSetupAge(out, store, origin, deps.now ?? Date.now);
  } catch (error) {
    out.fail(
      'doctor',
      `a check could not finish: ${error instanceof Error ? error.message : 'unknown error'}`,
      'docker compose logs app; run doctor again',
    );
  } finally {
    await store.destroy();
  }
  return out.list;
}

function checkConfig(out: Findings, env: RoleEnv): void {
  out.ok(
    'config',
    `valid; PUBLIC_URL ${env.publicUrl === null ? 'unset (the origin is chosen in setup)' : `freezes ${env.publicUrl.url}`}`,
  );
  if (env.trustedProxies === null) {
    out.warn(
      'trusted proxies',
      'TRUSTED_PROXIES is unset: the client address is the proxy’s, so per-client limits and the audit ip are wrong behind Caddy',
      'set TRUSTED_PROXIES to the proxy’s address range (compose.yaml sets it for the bundled Caddy)',
    );
  } else {
    out.ok(
      'trusted proxies',
      `X-Forwarded-For is believed from ${env.trustedProxies.entries.join(', ')} only`,
    );
  }
}

async function checkDatabase(out: Findings, store: Store): Promise<boolean> {
  const reasons: string[] = [];
  const state = await checkReadiness(store, {
    timeoutMs: 5000,
    onError: (component, error) =>
      reasons.push(`${component}: ${error instanceof Error ? error.message : 'error'}`),
  });
  if (state.database !== 'ok') {
    out.fail(
      'database',
      `cannot reach PostgreSQL${reasons[0] === undefined ? '' : ` (${reasons[0]})`}`,
      'docker compose ps postgres; docker compose logs postgres; check DATABASE_URL_FILE and secrets/db_password',
    );
    return false;
  }
  out.ok('database', 'PostgreSQL answers');
  if (state.migrations === 'ok') out.ok('migrations', 'every migration in this build is applied');
  else {
    out.fail(
      'migrations',
      state.migrations === 'pending'
        ? 'a migration in this build is not applied yet'
        : 'the migration table cannot be read',
      'docker compose run --rm migrate (app and worker wait for it; do not start them first)',
    );
  }
  if (state.queue === 'ok') out.ok('queue schema', 'graphile-worker’s schema is installed');
  else {
    out.fail(
      'queue schema',
      state.queue === 'pending'
        ? 'graphile-worker’s schema is not installed'
        : 'the queue schema cannot be read',
      'docker compose run --rm migrate installs it',
    );
  }
  return true;
}

async function checkMasterKey(out: Findings, store: Store, env: RoleEnv): Promise<void> {
  const probe = await readKeyProbe(store);
  if (probe === null) {
    out.warn(
      'master key',
      `no probe record yet (this key is ${env.masterKey.keyId})`,
      'start app or worker once: they write the probe, and refuse to start if the key does not open it',
    );
    return;
  }
  if ((await masterKeyReadiness(store, env.masterKey)) === 'ok') {
    out.ok('master key', `${env.masterKey.keyId} opens the stored probe`);
    return;
  }
  out.fail(
    'master key',
    probe.keyId === env.masterKey.keyId
      ? 'the stored probe does not verify (encryption_key_probe_corrupt)'
      : `encryption_key_mismatch: this file is ${env.masterKey.keyId}, the database was set up with ${probe.keyId}`,
    'restore the matching secrets/master_key from your backup; stored secrets cannot be opened without it',
  );
}

async function checkQueue(out: Findings, store: Store): Promise<void> {
  const status = await readQueueStatus(store);
  const alive = status.pools.filter((pool) => pool.secondsSilent <= POOL_SILENT_AFTER_SECONDS);
  const silent = status.pools.filter((pool) => pool.secondsSilent > POOL_SILENT_AFTER_SECONDS);
  if (alive.length === 0) {
    out.fail(
      'workers',
      status.pools.length === 0
        ? 'no worker pool has registered'
        : `no worker pool heartbeat in the last ${POOL_SILENT_AFTER_SECONDS}s`,
      'docker compose ps worker; docker compose logs worker',
    );
  } else {
    out.ok('workers', `${alive.length} worker pool(s) heartbeating`);
  }
  if (silent.length > 0 && alive.length > 0) {
    out.warn(
      'workers',
      `${silent.length} pool(s) silent for over ${POOL_SILENT_AFTER_SECONDS}s: ${silent.map((p) => p.poolId).join(', ')}`,
      'the stuck-turn sweep fences and releases them within minutes; docker compose logs worker',
    );
  }
  if (status.overdueJobs > 0) {
    out.warn(
      'queue lag',
      `${status.overdueJobs} job(s) due more than ${OVERDUE_AFTER_SECONDS}s ago and not started; the oldest ${status.oldestOverdueSeconds}s`,
      'usually the workers are down or saturated: docker compose logs worker',
    );
  } else {
    out.ok('queue lag', 'no job is overdue');
  }
  if (status.failedJobs > 0) {
    out.warn(
      'failed jobs',
      `${status.failedJobs} job(s) ran out of attempts and stay failed`,
      'see docker compose logs worker; a turn retry from the UI runs it again',
    );
  }
}

/** Origin findings; returns the effective origin (frozen or stored), or null. */
async function checkOrigin(
  out: Findings,
  store: Store,
  env: RoleEnv,
  deps: DoctorDeps,
): Promise<Origin | null> {
  const stored = await readOriginSetting(store);
  let origin: Origin | null = env.publicUrl;
  if (origin === null && stored?.url != null) {
    const parsed = parseOrigin(stored.url);
    origin = parsed.ok ? parsed.origin : null;
  }
  if (origin === null) {
    out.warn('origin', 'no origin is set', 'jury-forge setup domain <host> (or set PUBLIC_URL)');
    return null;
  }
  const mode = stored?.tlsMode ?? 'caddy';
  out.ok(
    'origin',
    `${origin.url}${env.publicUrl === null ? '' : ' (frozen by PUBLIC_URL)'}; TLS mode ${mode}`,
  );

  const dns = await checkOriginDns(origin.host, deps.dns ?? createDnsLookup());
  if (dns.ok) out.ok('origin dns', `${origin.host} resolves to ${dns.addresses.join(', ')}`);
  else if (dns.reason === 'dns_error') {
    out.warn('origin dns', 'the resolver did not answer', 'check the host’s DNS and try again');
  } else if (dns.reason === 'dns_unresolved') {
    out.fail(
      'origin dns',
      `${origin.host} has no A or AAAA record`,
      `create a record for ${origin.host} that points at this host`,
    );
  } else {
    out.fail(
      'origin dns',
      `${origin.host} resolves to an address that is not public`,
      'point the record at this host’s public address',
    );
  }

  const readiness = await new OriginService({
    store,
    publicUrl: env.publicUrl,
    probe: deps.tlsProbe ?? createTlsProbe(),
  }).readiness();
  switch (readiness.state) {
    case 'tls_issued':
      out.ok('tls', `certificate issued by ${readiness.issuer}, valid to ${readiness.valid_to}`);
      break;
    case 'tls_front':
      out.ok('tls', 'TLS ends in front, and GitHub verifies it (tls_front)');
      break;
    case 'tls_pending':
      out.warn(
        'tls',
        `waiting for a certificate (${readiness.reason})`,
        'DNS must point at this host, and ports 80 and 443 must be open',
      );
      break;
    case 'tls_front_unverified':
      out.warn(
        'tls',
        `TLS in front is not proved yet (${readiness.reason})`,
        'finish the webhook test as the owner; GitHub must verify the webhook’s certificate',
      );
      break;
    case 'origin_unset':
      break;
  }

  const pending = await readPendingOriginMove(store);
  const app = await readGithubApp(store);
  if (pending !== null && app !== null) {
    out.warn(
      'origin move',
      `moved to ${pending.origin}; no sign-in has confirmed the callback URL`,
      `set the App’s callback URL to ${callbackUrl(pending.origin)} at ${appSettingsUrl(app)}, then sign in`,
    );
  }
  return origin;
}

async function checkGithub(
  out: Findings,
  store: Store,
  env: RoleEnv,
  origin: Origin | null,
  deps: DoctorDeps,
): Promise<void> {
  const github = deps.github ?? createGithubTransport();
  const now = deps.now ?? Date.now;
  const app = await readGithubApp(store);
  if (app === null) {
    out.warn(
      'github app',
      'no GitHub App yet',
      'create it in setup (jury-forge setup domain, then the App step)',
    );
    return;
  }

  // The stack's own egress to github.com (OAuth) and api.github.com (the App JWT call).
  try {
    await github({ method: 'GET', url: 'https://github.com/', headers: {} });
    out.ok('egress', 'github.com answers from the stack');
  } catch (error) {
    if (!(error instanceof GithubUnreachableError)) throw error;
    out.fail(
      'egress',
      `github.com is not reachable from the stack (${error.message})`,
      'allow outbound HTTPS from the app container (the egress network; HTTPS_PROXY if you need one)',
    );
  }
  let jwt: string;
  try {
    jwt = await appJwt(store, env.masterKey, app, now());
    const info = await getAuthenticatedApp(github, jwt);
    out.ok('github app auth', `GitHub accepts App ${info.slug} (${info.id})`);
  } catch (error) {
    if (error instanceof GithubUnreachableError) {
      out.fail(
        'github app auth',
        `api.github.com is not reachable from the stack (${error.message})`,
        'allow outbound HTTPS from the app container (the egress network; HTTPS_PROXY if you need one)',
      );
    } else if (error instanceof GithubApiError) {
      out.fail(
        'github app auth',
        `GitHub refuses the App credentials (HTTP ${error.status})`,
        'the stored private key or App id is wrong or revoked: generate a new private key on GitHub, or recreate the App',
      );
    } else {
      throw error;
    }
    return;
  }

  try {
    const config = await getHookConfig(github, jwt);
    if (origin === null) {
      out.warn(
        'webhook',
        'cannot compare the webhook with an origin: none is set',
        'set the origin first',
      );
    } else {
      const result = checkFrontHookConfig(config, origin.url);
      if (result.ok)
        out.ok(
          'webhook',
          `GitHub delivers to ${webhookUrl(origin.url)} and verifies its certificate`,
        );
      else if (result.reason === 'insecure_ssl') {
        out.fail(
          'webhook',
          'GitHub does not verify the webhook’s certificate (insecure_ssl is not 0)',
          'App settings, Webhook: enable SSL verification (ADR-0036)',
        );
      } else {
        out.fail(
          'webhook',
          `the webhook URL on GitHub is ${config.url ?? 'unset'}, not ${webhookUrl(origin.url)}`,
          `set the App’s webhook URL to ${webhookUrl(origin.url)}`,
        );
      }
    }
  } catch (error) {
    if (!(error instanceof GithubApiError || error instanceof GithubUnreachableError)) throw error;
    out.warn(
      'webhook',
      `could not read the webhook configuration (${error.message})`,
      'run doctor again',
    );
  }

  const installation = await readActiveInstallation(store);
  if (installation === null) {
    out.warn(
      'installation',
      'no installation is selected',
      'sign in as the owner and choose the installation',
    );
  } else {
    try {
      const found = await getAppInstallation(github, jwt, installation.externalId);
      if (found === null) {
        out.fail(
          'installation',
          `GitHub has no installation ${installation.externalId} (${installation.accountLogin})`,
          'the App was uninstalled: reinstall it and choose the installation again',
        );
      } else if (found.suspended) {
        out.fail(
          'installation',
          `the installation on ${installation.accountLogin} is suspended on GitHub`,
          'unsuspend it in the account’s or organization’s installed Apps settings',
        );
      } else {
        out.ok(
          'installation',
          `${installation.accountLogin} (${installation.accountType}), active`,
        );
      }
    } catch (error) {
      if (!(error instanceof GithubApiError || error instanceof GithubUnreachableError))
        throw error;
      out.warn(
        'installation',
        `could not read the installation (${error.message})`,
        'run doctor again',
      );
    }
  }

  if (origin !== null) {
    const check = await readWebhookCheck(store);
    if (check.verified?.host === origin.host)
      out.ok(
        'webhook delivery',
        `a signed delivery arrived on ${origin.host} (${check.verified.guid})`,
      );
    else
      out.warn(
        'webhook delivery',
        `no signed delivery has reached ${origin.host} yet`,
        'as the owner, ask GitHub to redeliver its latest webhook',
      );
  }
}

/**
 * Providers (WP 1-19-2; ADR-0030): each one's state, a stale or failed catalog, and for a `local`
 * provider the addresses it is pinned to, whether it uses plain HTTP, and whether its name still
 * resolves to them (the egress rule refuses a changed answer, so a change means calls will fail).
 * Not checked here: that a key still works (`POST /api/v1/providers/:id/verify` does, and spends a
 * call), and provider reachability.
 */
async function checkProviders(out: Findings, store: Store, deps: DoctorDeps): Promise<void> {
  const providers = await listProviders(store);
  if (providers.length === 0) {
    out.ok('providers', 'none configured yet (add one in setup; reviews cannot run without one)');
    return;
  }
  const now = new Date((deps.now ?? Date.now)());
  const resolve = deps.resolve ?? resolveWithSystem;
  for (const provider of providers) {
    const check = `provider ${provider.name}`;
    if (provider.status === 'disabled') {
      out.ok(check, 'disabled');
      continue;
    }
    if (provider.status === 'degraded' || provider.status === 'configuration_error') {
      out.warn(
        check,
        `${provider.status}; the last refresh failed with ${provider.lastRefreshError ?? 'an error'}`,
        `POST /api/v1/providers/${provider.id}/verify as the owner; check the key, the provider's status, and the egress network`,
      );
    } else if (catalogFreshness(provider.catalogFetchedAt, now) === 'stale') {
      out.warn(
        check,
        `the model catalog was last fetched ${provider.catalogFetchedAt?.toISOString() ?? 'never'}`,
        `POST /api/v1/providers/${provider.id}/refresh as the owner; check that the worker runs`,
      );
    } else {
      out.ok(
        check,
        `${provider.status}, catalog fetched ${provider.catalogFetchedAt?.toISOString()}`,
      );
    }
    if (provider.kind !== 'local') continue;

    const pinned = provider.pinnedAddresses ?? [];
    const plainHttp = provider.allowedOrigin.startsWith('http:');
    const crossesNetwork = pinned.some((address) => classifyAddress(address) !== 'loopback');
    if (plainHttp && crossesNetwork) {
      out.warn(
        `${check} transport`,
        `${provider.allowedOrigin} is plain HTTP to ${pinned.join(', ')}: code and prompts cross the network unencrypted`,
        'serve the model over TLS, or keep it on loopback (ADR-0030)',
      );
    } else {
      out.ok(
        `${check} transport`,
        `${provider.allowedOrigin}, ${plainHttp ? 'plain HTTP on loopback' : 'HTTPS'}, pinned to ${pinned.join(', ')}`,
      );
    }
    const host = new URL(provider.allowedOrigin).hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) !== 0) continue;
    try {
      const answer = new Set(await resolve(host));
      const same = answer.size === pinned.length && pinned.every((address) => answer.has(address));
      if (!same) {
        out.warn(
          `${check} address`,
          `${host} now resolves to ${[...answer].join(', ')}, not the pinned ${pinned.join(', ')}; calls are refused`,
          'if the move is intended, delete the provider and add it again (it is pinned again, with the owner re-authenticating)',
        );
      }
    } catch {
      out.warn(
        `${check} address`,
        `${host} does not resolve from the app container`,
        'check the name, the Docker network, and extra_hosts for host.docker.internal',
      );
    }
  }
}

async function checkSetupAge(
  out: Findings,
  store: Store,
  origin: Origin | null,
  now: () => number,
): Promise<void> {
  const state = await readSetupState(store);
  if (state === 'ready' || state === 'degraded') {
    out.ok('setup', `state ${state}`);
    return;
  }
  const [startedAt, app, installation, webhook] = await Promise.all([
    readSetupStartedAt(store),
    readGithubApp(store),
    readActiveInstallation(store),
    readWebhookCheck(store),
  ]);
  const step = nextSetupStep(state, {
    originSet: origin !== null,
    appSet: app !== null,
    installationSet: installation !== null,
    webhookVerified: origin !== null && webhook.verified?.host === origin.host,
  });
  const days = startedAt === null ? 0 : Math.floor((now() - startedAt.getTime()) / 86_400_000);
  if (days >= SETUP_STALE_DAYS) {
    out.warn(
      'setup',
      `incomplete for ${days} days; state ${state}, next step ${step ?? 'none'}`,
      'finish setup, or run jury-forge setup token for a new token if no owner has claimed',
    );
  } else {
    out.ok('setup', `state ${state}${step === null ? '' : `, next step ${step}`}`);
  }
}

// ---------------------------------------------------------------------------------------------

const LABEL = { ok: '  ok  ', warn: '  warn', fail: '  FAIL' } as const;

/** The same layout as the host script: a level, a name, a detail, and a `fix:` line. */
export function formatFindings(findings: readonly Finding[]): string {
  const lines: string[] = [];
  for (const finding of findings) {
    lines.push(`${LABEL[finding.level]}  ${finding.check.padEnd(16)} ${finding.detail}`);
    if (finding.fix !== undefined) lines.push(`        fix: ${finding.fix}`);
  }
  return `${lines.join('\n')}\n`;
}

export interface DoctorIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

/** `main.js doctor`: exit 0 with no failure, 1 on any failure, 2 on bad usage. */
export async function runDoctorCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: DoctorIo = process,
  deps: DoctorDeps = {},
): Promise<number> {
  if (argv.length > 0) {
    io.stderr.write('usage: doctor\n');
    return 2;
  }
  const findings = await runDoctor(env, deps);
  io.stdout.write(formatFindings(findings));
  return findings.some((finding) => finding.level === 'fail') ? 1 : 0;
}
