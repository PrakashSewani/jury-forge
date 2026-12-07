// The `app` role's HTTP servers (technical-approach §3.5):
// - the main server (port 3000 on the internal network, behind Caddy);
// - the setup server (`SETUP_BIND`, loopback by default): `/healthz` and the pre-claim setup API
//   under `/setup/api/` (WP 1-15b): `GET state`, `POST token`, and `POST origin` (Stage 1.5); the
//   GitHub App step (WP 1-16a): `POST github/manifest`, its callback
//   `GET /setup/github/manifest/callback`, and `POST github/app` (manual entry); and a minimal
//   `GET /setup` page for the browser round trip; and `POST claim`, the claim's start (WP 1-16b).
// - the main server also serves sign-in and the claim's public half (auth-routes.ts, WP 1-16b),
//   and the owner's installation choice, the webhook self-test, and the webhook receiver
//   (github-setup-routes.ts, WP 1-16c), re-authentication (`POST /api/auth/reauth`), and the
//   owner's origin move (origin-move-routes.ts, WP 1-16d), and the owner's provider API
//   (`/api/v1/providers`, provider-routes.ts, WP 1-19-2).
//
// The setup listener answers only a loopback `Host` (`localhost`, `127.0.0.1`, `[::1]`, any port),
// so a page on another name that DNS-rebinds to 127.0.0.1 gets 421. A POST that a browser marks as
// from another origin (`Origin`, or `Sec-Fetch-Site: cross-site`) gets 403. The token in the body
// is what authorizes, so it is also the CSRF defence. Bodies are JSON or an HTML form, at most
// 8 KiB. Errors are problem details (RFC 9457) with a stable `code`.
//
// Internal routes (`/healthz`, `/readyz`, `/api/internal/tls/allow`) are for the Docker network.
// They skip `Host` pinning, and they refuse any request that came through a proxy: Caddy adds
// forwarding headers to everything it proxies, and the Caddyfile also blocks these paths.
// Every other route is pinned to the origin (ADR-0021): 503 `origin_unset` before one exists, and
// 421 for any other `Host`. The `Host` header never defines the origin.
//
// `/healthz` is liveness and checks nothing (observability.md §9). `/readyz` is 200 when the
// process's own dependencies are ok and 503 otherwise, with a breakdown and never an error
// message. The origin and TLS state are reported in the body and do not fail readiness, so the
// stack can start before setup (owner decision, 2026-11-28). So are the setup state and a
// bootstrap-token pause (WP 1-15b), which also logs at `error` when it starts.

import { hostOf, type SetupState } from '@jury-forge/domain';
import type { ActiveSession, ComponentState, StoreReadiness } from '@jury-forge/store';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
} from 'fastify';
import { type AuthPort, addAuthRoutes } from './auth-routes.ts';
import { type AuthService, reauthUntil } from './auth-service.ts';
import { addFeedbackRoutes, type FeedbackPort } from './feedback-routes.ts';
import type { GithubAppStep } from './github-app-step.ts';
import { addGithubSetupRoutes, type GithubSetupPort } from './github-setup-routes.ts';
import {
  addFormParser,
  addPathOnlyLogging,
  addProblemHandler,
  sendProblem,
  wantsHtml,
} from './http-common.ts';
import { addOriginMoveRoutes, type OriginMovePort } from './origin-move-routes.ts';
import type { PendingMoveView } from './origin-move-service.ts';
import type { AskDecision, OriginReadiness, OriginState } from './origin-service.ts';
import {
  addProbeRoutes,
  addProviderRoutes,
  type ProbePort,
  type ProviderPort,
} from './provider-routes.ts';
import { addReviewerRoutes, type ReviewerPort } from './reviewer-routes.ts';
import { addSessionRoutes, type SessionsPort } from './sessions-routes.ts';
import {
  appCreatedPage,
  type HomeSetup,
  manifestHandoffPage,
  PAGE_HEADERS,
  setupHomePage,
} from './setup-pages.ts';
import { SetupProblem, type SetupService, type SetupStatus } from './setup-service.ts';
import type { TrustedProxies } from './trusted-proxies.ts';
import { addWebRoutes, WEB_BASE, type WebAssets } from './web-static.ts';

export const APP_PORT = 3000;

/** The datastore's components, plus the master key (its probe opens; WP 1-15a). */
export type AppComponents = StoreReadiness & { master_key: ComponentState };

/** The setup state and a bootstrap-token pause (WP 1-15b): reported, never a 503. */
export type SetupReadiness =
  | { state: SetupState; token_paused_until: string | null }
  | { state: 'error' };

export interface Readiness {
  status: 'ready' | 'not_ready';
  components: AppComponents;
  origin: OriginReadiness | { state: 'error' };
  setup?: SetupReadiness;
}

export interface OriginPort {
  current(): Promise<OriginState>;
  ask(domain: string): Promise<AskDecision>;
  readiness(): Promise<OriginReadiness>;
}

export interface AppServerOptions {
  logger: FastifyBaseLogger;
  readiness: () => Promise<AppComponents>;
  origin: OriginPort;
  /** The setup state for the `/readyz` body; omitted when not given. */
  setup?: () => Promise<SetupReadiness>;
  /** Sign-in and the claim's public half (WP 1-16b); omitted in tests that do not need it. */
  auth?: AuthPort & Pick<AuthService, 'requireFreshOwner'>;
  /** The owner's origin move (WP 1-16d); it needs `auth`. */
  originMove?: OriginMovePort;
  /** The owner's provider API (WP 1-19-2); it needs `auth`. */
  providers?: ProviderPort;
  /** The owner's verdicts on findings (WP 1-38); it needs `auth`. */
  feedback?: FeedbackPort;
  /** The owner's read API on sessions (WP 1-42); it needs `auth`. */
  sessions?: SessionsPort;
  /** The owner's reviewer and settings (WP 1-43); it needs `auth`. */
  reviewer?: ReviewerPort;
  /** The owner's capability probes (WP 1-19a-2); they need `auth`. */
  probes?: ProbePort;
  /** The owner's GitHub steps and the webhook receiver (WP 1-16c); they need `auth`. */
  github?: GithubSetupPort;
  /** `TRUSTED_PROXIES` (WP 1-16c): then `request.ip` is the client behind them. */
  trustedProxies?: TrustedProxies | null;
  /** The built web app, served under /app/ (WP 1-40); null or omitted: /app/ says it is not in this build. */
  web?: WebAssets | null;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    internal?: boolean;
  }
}

const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'via',
];

export function buildAppServer(options: AppServerOptions): FastifyInstance {
  // The OAuth callback's query carries a one-time code, so requests are logged by path only.
  // Behind `TRUSTED_PROXIES`, `request.ip` is the right-most untrusted `X-Forwarded-For` address.
  // `Host` pinning reads the `Host` header itself, never `X-Forwarded-Host`.
  const trusted = options.trustedProxies ?? null;
  const app = Fastify({
    loggerInstance: options.logger,
    disableRequestLogging: true,
    ...(trusted === null ? {} : { trustProxy: (address: string) => trusted.trusts(address) }),
  });
  const { origin } = options;
  addPathOnlyLogging(app);
  addFormParser(app);
  addProblemHandler(app, 'app');

  // Routing runs before onRequest, so the route's own flag decides, not a path prefix.
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.config.internal === true) {
      if (cameThroughProxy(request)) return reply.code(404).send({ error: 'not_found' });
      return;
    }
    let state: OriginState;
    try {
      state = await origin.current();
    } catch (error) {
      request.log.error({ err: error }, 'cannot read the origin setting');
      return reply.code(503).send({ error: 'unavailable' });
    }
    if (state.origin === null) return reply.code(503).send({ error: 'origin_unset' });
    if (hostOf(request.headers.host ?? '') !== state.origin.host) {
      return reply.code(421).send({ error: 'misdirected_request' });
    }
  });

  addHealthz(app, true);

  // The healthcheck probes this every 10 s; only warnings and errors are logged for it.
  app.get('/readyz', { logLevel: 'warn', config: { internal: true } }, async (request, reply) => {
    const [components, originReadiness, setup] = await Promise.all([
      options.readiness(),
      origin.readiness().catch((error: unknown) => {
        request.log.warn({ err: error }, 'cannot read the origin state');
        return { state: 'error' as const };
      }),
      options.setup?.().catch((error: unknown): SetupReadiness => {
        request.log.warn({ err: error }, 'cannot read the setup state');
        return { state: 'error' };
      }),
    ]);
    const ready =
      Object.values(components).every((state) => state === 'ok') &&
      originReadiness.state !== 'error';
    const body: Readiness = {
      status: ready ? 'ready' : 'not_ready',
      components,
      origin: originReadiness,
      ...(setup === undefined ? {} : { setup }),
    };
    return reply
      .code(ready ? 200 : 503)
      .header('cache-control', 'no-store')
      .send(body);
  });

  const { auth, github, originMove, providers, probes, feedback, sessions, reviewer } = options;
  if (options.web !== undefined) addWebRoutes(app, options.web);
  if (auth !== undefined) {
    const homeSetup =
      github === undefined
        ? undefined
        : async (session: ActiveSession): Promise<HomeSetup> => {
            const shown = (error: unknown) => {
              if (error instanceof SetupProblem) return { error: error.message };
              app.log.error({ err: error }, 'cannot read the GitHub setup state');
              return { error: 'see the app log' };
            };
            const [installations, webhook, originView] = await Promise.all([
              github.installations().catch(shown),
              github.webhookStatus().catch(shown),
              origin
                .current()
                .then((state) => ({
                  url: state.origin?.url ?? null,
                  frozen: state.frozen,
                  tls_mode: state.tlsMode,
                  reauth_until: reauthUntil(session)?.toISOString() ?? null,
                }))
                .catch(shown),
            ]);
            return { installations, webhook, origin: originView };
          };
    addAuthRoutes(app, auth, homeSetup, options.web == null ? '/' : `${WEB_BASE}/`);
    if (github !== undefined) addGithubSetupRoutes(app, auth, github);
    if (originMove !== undefined) addOriginMoveRoutes(app, auth, originMove);
    if (providers !== undefined) addProviderRoutes(app, providers);
    if (feedback !== undefined) addFeedbackRoutes(app, feedback);
    if (sessions !== undefined) addSessionRoutes(app, sessions);
    if (reviewer !== undefined) addReviewerRoutes(app, reviewer);
    if (probes !== undefined) addProbeRoutes(app, probes);
  }

  // Caddy's on-demand TLS `ask` (deployment.md §4): 200 allows a certificate, anything else refuses.
  app.get<{ Querystring: { domain?: string } }>(
    '/api/internal/tls/allow',
    { config: { internal: true } },
    async (request, reply) => {
      const domain = request.query.domain;
      if (typeof domain !== 'string' || domain === '') {
        return reply.code(400).send({ error: 'domain_required' });
      }
      let decision: AskDecision;
      try {
        decision = await origin.ask(domain);
      } catch (error) {
        request.log.error({ err: error }, 'tls ask: cannot read the origin setting');
        return reply.code(503).send({ allow: false, reason: 'unavailable' });
      }
      request.log.info({ domain, decision }, 'tls ask');
      if (decision === 'allow') return reply.code(200).send({ allow: true });
      return reply
        .code(decision === 'rate_limited' ? 429 : 403)
        .send({ allow: false, reason: decision });
    },
  );

  return app;
}

/** The setup state, plus a move still waiting for its callback to be pasted (WP 1-16d). */
export type SetupStatusView = SetupStatus & { origin_move: PendingMoveView | null };

export type SetupPort = Pick<SetupService, 'activate' | 'setOrigin'> & {
  status(): Promise<SetupStatusView>;
} & Pick<GithubAppStep, 'startManifest' | 'completeManifest' | 'enterApp'> &
  Pick<AuthService, 'startClaim'>;

export const SETUP_BODY_LIMIT = 8 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function buildSetupServer(options: {
  logger: FastifyBaseLogger;
  setup: SetupPort;
}): FastifyInstance {
  // Fastify's request log records the whole URL, and the manifest callback's query carries the
  // one-time `code` and `state` (found by the WP 1-16a integration test). The setup listener logs
  // the path only.
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: SETUP_BODY_LIMIT,
    disableRequestLogging: true,
  });
  const { setup } = options;
  addPathOnlyLogging(app);
  addFormParser(app);

  app.addHook('onRequest', async (request, reply) => {
    if (!isLoopbackHost(request.headers.host)) {
      return sendProblem(reply, new SetupProblem(421, 'misdirected_request', 'Use localhost.'));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && isCrossOrigin(request)) {
      return sendProblem(
        reply,
        new SetupProblem(403, 'cross_origin', 'Setup accepts requests from its own page only.'),
      );
    }
  });

  addProblemHandler(app, 'setup');

  addHealthz(app, false);

  // The pages for the steps that need a browser (setup-pages.ts). Forms post with
  // `Accept: text/html`, so the manifest step answers with the hand-off page.
  app.get('/setup', async (_request, reply) =>
    reply.headers(PAGE_HEADERS).type('text/html; charset=utf-8').send(setupHomePage()),
  );
  app.post('/setup/api/github/manifest', async (request, reply) => {
    const handoff = await setup.startManifest(request.body, {
      ...context(request),
      // Checked by the onRequest hook: a loopback name, so the redirect stays on this machine.
      setupHost: (request.headers.host as string).trim().toLowerCase(),
    });
    if (wantsHtml(request)) {
      return reply
        .headers(PAGE_HEADERS)
        .type('text/html; charset=utf-8')
        .send(manifestHandoffPage(handoff));
    }
    return reply.header('cache-control', 'no-store').send(handoff);
  });
  app.get('/setup/github/manifest/callback', async (request, reply) => {
    const created = await setup.completeManifest(request.query, context(request));
    if (wantsHtml(request)) {
      return reply
        .headers(PAGE_HEADERS)
        .type('text/html; charset=utf-8')
        .send(appCreatedPage(created));
    }
    return reply.header('cache-control', 'no-store').send(created);
  });
  // The claim starts here, with the token, and continues on the public origin (auth-routes.ts).
  app.post('/setup/api/claim', async (request, reply) => {
    const started = await setup.startClaim(request.body, context(request));
    if (wantsHtml(request)) {
      return reply.header('cache-control', 'no-store').redirect(started.authorize_url, 303);
    }
    return reply.header('cache-control', 'no-store').send(started);
  });
  app.post('/setup/api/github/app', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await setup.enterApp(request.body, context(request))),
  );
  app.get('/setup/api/state', async (_request, reply) =>
    reply.header('cache-control', 'no-store').send(await setup.status()),
  );
  app.post('/setup/api/token', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await setup.activate(request.body, context(request))),
  );
  app.post('/setup/api/origin', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await setup.setOrigin(request.body, context(request))),
  );

  return app;
}

/** The `Host` of a loopback request: `localhost`, `127.0.0.1`, or `[::1]`, with any port. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  const match = /^(\[[^\]]*\]|[^:]*)(?::\d{1,5})?$/.exec(host.trim().toLowerCase());
  return match !== null && LOOPBACK_HOSTS.has(match[1] as string);
}

function isCrossOrigin(request: FastifyRequest): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return true;
  const origin = request.headers.origin;
  if (origin === undefined) return false;
  try {
    const url = new URL(origin);
    return !(url.protocol === 'http:' || url.protocol === 'https:') || !isLoopbackHost(url.host);
  } catch {
    // `Origin: null` (a sandboxed or file page) and anything unparsable.
    return true;
  }
}

function context(request: FastifyRequest): { ip: string; requestId: string } {
  return { ip: request.socket.remoteAddress ?? 'unknown', requestId: request.id };
}

function addHealthz(app: FastifyInstance, internal: boolean): void {
  app.get('/healthz', { logLevel: 'warn', config: { internal } }, async (_request, reply) =>
    reply.header('cache-control', 'no-store').send({ status: 'ok' }),
  );
}

function cameThroughProxy(request: FastifyRequest): boolean {
  return FORWARDING_HEADERS.some((name) => request.headers[name] !== undefined);
}
