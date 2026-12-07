// The `app` role (deployment.md §3): the main HTTP server on port 3000 and the setup listener on
// `SETUP_BIND`. In Compose, port 3000 is only on the internal network (`expose`, no `ports`), and
// the setup port is published on host loopback only. The image runs it as `main.js app`.
// It refuses to start when the master key does not open the key probe (WP 1-15a). Before the owner
// claim it issues the bootstrap token if none is live, and serves the setup API (WP 1-15b). After
// it, the owner picks the installation and runs the webhook self-test (WP 1-16c).

import { hostname, networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Egress, EgressRule, Resolve } from '@jury-forge/gateway';
import {
  checkReadiness,
  createStore,
  GraphileJobQueue,
  readSetupState,
  readTokenStatus,
} from '@jury-forge/store';
import type { Logger } from 'pino';
import { AuthService } from './auth-service.ts';
import { createDnsLookup, type DnsLookup } from './dns-check.ts';
import { EnvError, loadRoleEnv, type RoleEnv } from './env.ts';
import { FeedbackService } from './feedback-service.ts';
import { createForge } from './forge.ts';
import { GithubAppStep } from './github-app-step.ts';
import { createGithubTransport, type GithubTransport } from './github-client.ts';
import { GithubSetup } from './github-setup-service.ts';
import { APP_PORT, type AppComponents, buildAppServer, buildSetupServer } from './http.ts';
import { createLogger } from './logger.ts';
import {
  MasterKeyCheckError,
  masterKeyReadiness,
  verifyMasterKeyAtStart,
} from './master-key-check.ts';
import { OriginMover } from './origin-move-service.ts';
import { OriginService } from './origin-service.ts';
import { ProbeService } from './probe-service.ts';
import { ProviderService } from './provider-service.ts';
import { ReviewerService } from './reviewer-service.ts';
import { SessionsService } from './sessions-service.ts';
import { SetupService } from './setup-service.ts';
import { issueTokenAtStart } from './setup-token.ts';
import { waitForSignal } from './shutdown.ts';
import { createTlsProbe, type TlsProbe } from './tls-probe.ts';
import { turnJobSpec } from './turn-job.ts';
import { loadWebAssets, type WebAssets } from './web-static.ts';
import { WebhookIngest } from './webhook-ingest.ts';

export interface RunningApp {
  /** The bound addresses, for tests that listen on port 0. */
  appPort: number;
  setupPort: number;
  stop: () => Promise<void>;
}

export interface StartAppOptions {
  env: RoleEnv;
  logger: Logger;
  /** Defaults to 3000; tests pass 0. */
  appPort?: number;
  /** Defaults to 0.0.0.0, the container's interfaces; tests pass 127.0.0.1. */
  appHost?: string;
  /** Defaults to a TLS handshake with `caddy:443`; tests pass a fake. */
  tlsProbe?: TlsProbe;
  /** Defaults to the system resolver; tests pass a fake. */
  dns?: DnsLookup;
  /** Defaults to the client pinned to api.github.com; tests pass a fake. */
  github?: GithubTransport;
  /** Builds the egress for a provider call; defaults to the real module, tests pass a fake network. */
  providerEgress?: (rule: EgressRule) => Egress;
  /** Resolves a `local` provider's host; defaults to the system resolver. */
  providerResolve?: Resolve;
  /** Calls that may reach a provider (and probes that may start) each minute; tests raise it. */
  providerBurst?: number;
  /** Where the built web app is; defaults to `web/` beside `dist/` in the image, or the repository's build. */
  webRoot?: string;
}

/**
 * The built web app (WP 1-40): `web/` next to `dist/` in the image, else the repository's own build when run from
 * source. Null when there is none; the app then says so at /app/ and the setup pages still work.
 */
function webAssetsFor(webRoot: string | undefined): WebAssets | null {
  const candidates =
    webRoot === undefined
      ? ['../web', '../../web/dist'].map((path) => fileURLToPath(new URL(path, import.meta.url)))
      : [webRoot];
  for (const candidate of candidates) {
    const assets = loadWebAssets(candidate);
    if (assets !== null) return assets;
  }
  return null;
}

export async function startApp(options: StartAppOptions): Promise<RunningApp> {
  const { env, logger } = options;
  const store = createStore({ databaseUrl: env.databaseUrl, maxConnections: 5 });
  try {
    await verifyMasterKeyAtStart(store, env.masterKey);
    await issueTokenAtStart(store, logger);
  } catch (error) {
    await store.destroy();
    throw error;
  }
  const origin = new OriginService({
    store,
    publicUrl: env.publicUrl,
    probe: options.tlsProbe ?? createTlsProbe(),
  });
  const github = options.github ?? createGithubTransport();
  const dns = options.dns ?? createDnsLookup();
  const setupService = new SetupService({
    store,
    origin,
    dns,
    onReadinessError: (error) =>
      logger.warn({ listener: 'setup', err: error }, 'cannot read the origin state'),
    onPause: (until) =>
      logger.error(
        { listener: 'setup', code: 'setup_paused', paused_until: until.toISOString() },
        'too many wrong setup tokens: setup is paused for 15 minutes',
      ),
  });
  const auth = new AuthService({
    store,
    setup: setupService,
    origin,
    github,
    masterKey: env.masterKey,
  });
  // Only enqueues: the `worker` role takes the jobs (a probe, a webhook delivery).
  const queue = new GraphileJobQueue(store, { databaseUrl: env.databaseUrl });
  const githubSetup = new GithubSetup({
    store,
    origin,
    github,
    masterKey: env.masterKey,
    ingest: new WebhookIngest({ store, queue }),
  });
  const mover = new OriginMover({
    store,
    origin,
    github,
    masterKey: env.masterKey,
    dns,
    onOutOfSync: ({ webhookUrl }) =>
      logger.error(
        { code: 'hook_out_of_sync', webhook_url: webhookUrl },
        "a failed origin move left GitHub's webhook URL changed: set it back on GitHub",
      ),
  });
  // What a provider may not point at: this instance's own listeners and names, and its database
  // (ADR-0030 §4). The ports are filled in once the servers are listening.
  const ownPorts: number[] = [];
  const databaseHost = hostOf(env.databaseUrl);
  const providers = new ProviderService({
    store,
    masterKey: env.masterKey,
    auth,
    self: () => ({
      ports: ownPorts,
      addresses: Object.values(networkInterfaces())
        .flatMap((list) => list ?? [])
        .map((entry) => entry.address),
      hosts: ['app', 'worker', 'migrate', 'caddy', 'postgres', hostname().toLowerCase()].concat(
        databaseHost === null ? [] : [databaseHost],
      ),
    }),
    proxyUrl: process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? null,
    ...(options.providerEgress === undefined ? {} : { egressFor: options.providerEgress }),
    ...(options.providerResolve === undefined ? {} : { resolve: options.providerResolve }),
    ...(options.providerBurst === undefined ? {} : { networkBurst: options.providerBurst }),
  });
  const probes = new ProbeService({
    store,
    auth,
    queue,
    ...(options.providerBurst === undefined ? {} : { startBurst: options.providerBurst }),
  });
  const app = buildAppServer({
    logger,
    origin,
    auth,
    providers,
    feedback: new FeedbackService({ store, auth }),
    sessions: new SessionsService({ store, auth }),
    reviewer: new ReviewerService({
      store,
      auth,
      tryReview: {
        forgeFor: async () =>
          createForge({
            store,
            masterKey: env.masterKey,
            proxyUrl: process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? null,
          }),
        // The turn's job is queued in the transaction that creates the turn.
        enqueue: async (tx, turn) => {
          await queue.enqueueTx(tx, turnJobSpec(turn.orgId, turn.turnId, turn.sessionId));
        },
      },
    }),
    probes,
    github: githubSetup,
    originMove: mover,
    trustedProxies: env.trustedProxies,
    web: webAssetsFor(options.webRoot),
    readiness: async (): Promise<AppComponents> => {
      const components = await checkReadiness(store, {
        onError: (component, error) =>
          logger.warn({ component, err: error }, 'readiness check failed'),
      });
      const masterKey =
        components.database === 'ok'
          ? await masterKeyReadiness(store, env.masterKey).catch((error: unknown) => {
              logger.warn({ component: 'master_key', err: error }, 'readiness check failed');
              return 'error' as const;
            })
          : 'error';
      return { ...components, master_key: masterKey };
    },
    setup: async () => {
      const [state, token] = await Promise.all([readSetupState(store), readTokenStatus(store)]);
      return { state, token_paused_until: token.pausedUntil?.toISOString() ?? null };
    },
  });
  const setupLogger = logger.child({ listener: 'setup' });
  const appStep = new GithubAppStep({
    store,
    setup: setupService,
    origin,
    github,
    masterKey: env.masterKey,
  });
  const setup = buildSetupServer({
    logger: setupLogger,
    setup: {
      status: async () => ({
        ...(await setupService.status()),
        origin_move: await mover.pending(),
      }),
      activate: (body, context) => setupService.activate(body, context),
      setOrigin: (body, context) => setupService.setOrigin(body, context),
      startManifest: (body, context) => appStep.startManifest(body, context),
      completeManifest: (query, context) => appStep.completeManifest(query, context),
      enterApp: (body, context) => appStep.enterApp(body, context),
      startClaim: (body, context) => auth.startClaim(body, context),
    },
  });
  const stop = async () => {
    await Promise.allSettled([app.close(), setup.close()]);
    await store.destroy();
  };
  try {
    await app.listen({ host: options.appHost ?? '0.0.0.0', port: options.appPort ?? APP_PORT });
    if (!env.setupBind.loopback) {
      logger.warn(
        { setupBind: `${env.setupBind.host}:${env.setupBind.port}` },
        'SETUP_BIND is not loopback: publish it on host loopback only (127.0.0.1:8080:8080)',
      );
    }
    await setup.listen({ host: env.setupBind.host, port: env.setupBind.port });
  } catch (error) {
    await stop();
    throw error;
  }
  if (env.publicUrl !== null) {
    logger.info({ origin: env.publicUrl.url }, 'PUBLIC_URL freezes the origin');
  }
  if (env.trustedProxies === null) {
    logger.info('TRUSTED_PROXIES is unset: the client address is the socket peer');
  } else {
    logger.info(
      { trustedProxies: env.trustedProxies.entries },
      'X-Forwarded-For is read from these peers only',
    );
  }
  const appPort = portOf(app.server.address());
  const setupPort = portOf(setup.server.address());
  ownPorts.push(appPort, setupPort);
  return { appPort, setupPort, stop };
}

/** `main.js app`: runs until SIGTERM or SIGINT. Exit 1 on a bad environment or a failed bind. */
export async function runApp(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  if (argv.length > 0) {
    process.stderr.write('usage: app\n');
    return 2;
  }
  let roleEnv: RoleEnv;
  try {
    roleEnv = loadRoleEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      process.stderr.write(`app: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  const logger = createLogger(roleEnv.logLevel, 'app');
  const { signal, dispose } = waitForSignal();
  let running: RunningApp;
  try {
    running = await startApp({ env: roleEnv, logger });
  } catch (error) {
    dispose();
    if (error instanceof MasterKeyCheckError) {
      logger.fatal({ code: error.code }, error.message);
    } else {
      logger.fatal({ err: error }, 'app failed to start');
    }
    return 1;
  }
  logger.info('app started');
  const received = await signal;
  logger.info({ signal: received }, 'app stopping');
  await running.stop();
  logger.info('app stopped');
  return 0;
}

/** The host of a database URL, lower case, or null when it has none. */
function hostOf(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

function portOf(address: ReturnType<import('node:net').Server['address']>): number {
  return typeof address === 'object' && address !== null ? address.port : 0;
}
