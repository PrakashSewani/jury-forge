// The sign-in routes on the main server, behind Caddy on the stored origin (WP 1-16b). The main
// server's `Host` pinning applies to all of them (ADR-0021), so the cookies and redirects are only
// ever for the stored origin. See auth-service.ts for the flow.

import type { ActiveSession } from '@jury-forge/store';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  type AuthService,
  CLAIM_COOKIE,
  CLAIM_COOKIE_MAX_AGE_S,
  SESSION_COOKIE,
  SESSION_COOKIE_MAX_AGE_S,
} from './auth-service.ts';
import { hostCookie, readCookie, wantsHtml } from './http-common.ts';
import { claimConfirmPage, type HomeSetup, homePage, PAGE_HEADERS } from './setup-pages.ts';

export type AuthPort = Pick<
  AuthService,
  | 'startLogin'
  | 'callback'
  | 'confirmClaim'
  | 'session'
  | 'csrfForSession'
  | 'logout'
  | 'requireOwner'
  | 'startReauth'
>;

/** `homeSetup` adds the owner's GitHub steps to `/` (WP 1-16c). */
export function addAuthRoutes(
  app: FastifyInstance,
  auth: AuthPort,
  homeSetup?: (session: ActiveSession) => Promise<HomeSetup>,
  /** Where a finished sign-in, re-authentication, or claim lands: the web app when this build has one (WP 1-41). */
  landing = '/',
): void {
  app.get('/', async (request, reply) => {
    const token = readCookie(request, SESSION_COOKIE);
    const session = await auth.session(token);
    if (session === null || token === undefined) return html(reply).send(homePage(null));
    const setup = homeSetup === undefined ? undefined : await homeSetup(session);
    return html(reply).send(
      homePage({
        login: session.user.login,
        csrf: auth.csrfForSession(token),
        ...(setup === undefined ? {} : { setup }),
      }),
    );
  });

  app.get('/api/auth/session', async (request, reply) => {
    const token = readCookie(request, SESSION_COOKIE);
    const session = await auth.session(token);
    reply.header('cache-control', 'no-store');
    if (session === null) return reply.code(401).send({ code: 'not_signed_in' });
    const { user } = session;
    return reply.send({
      // The token a change must send as `x-csrf-token` (the same value the home page carries). Only the
      // holder of this session sees it, and the answer is never cached.
      csrf: token === undefined ? undefined : auth.csrfForSession(token),
      user: {
        login: user.login,
        name: user.name,
        avatar_url: user.avatarUrl,
        github_id: user.githubId,
      },
    });
  });

  app.get('/api/auth/github', async (request, reply) => {
    const { authorize_url: url } = await auth.startLogin(context(request));
    return reply.header('cache-control', 'no-store').redirect(url, 302);
  });

  app.get('/api/auth/github/callback', async (request, reply) => {
    const result = await auth.callback(request.query, {
      ...context(request),
      sessionToken: readCookie(request, SESSION_COOKIE),
    });
    if (result.kind === 'reauthenticated') {
      return reply.header('cache-control', 'no-store').redirect(landing, 303);
    }
    if (result.kind === 'session') {
      return reply
        .header(
          'set-cookie',
          hostCookie(SESSION_COOKIE, result.sessionToken, SESSION_COOKIE_MAX_AGE_S),
        )
        .header('cache-control', 'no-store')
        .redirect(landing, 303);
    }
    reply.header('set-cookie', hostCookie(CLAIM_COOKIE, result.nonce, CLAIM_COOKIE_MAX_AGE_S));
    if (!wantsHtml(request)) {
      return reply.header('cache-control', 'no-store').send({
        claimant: { login: result.claimant.login, name: result.claimant.name },
        installations: result.installations,
        csrf: result.csrf,
      });
    }
    return html(reply).send(
      claimConfirmPage({
        login: result.claimant.login,
        name: result.claimant.name,
        installations: result.installations,
        csrf: result.csrf,
      }),
    );
  });

  // The owner confirms it is them with a fresh GitHub round trip (WP 1-16d); the callback above
  // stamps the session. A browser form is sent on to GitHub; a client gets the URL.
  app.post('/api/auth/reauth', async (request, reply) => {
    const { authorize_url: url } = await auth.startReauth(readCookie(request, SESSION_COOKIE), {
      body: request.body,
      origin: request.headers.origin,
    });
    if (wantsHtml(request)) return reply.header('cache-control', 'no-store').redirect(url, 303);
    return reply.header('cache-control', 'no-store').send({ authorize_url: url });
  });

  app.post('/api/auth/github/claim', async (request, reply) => {
    const { sessionToken } = await auth.confirmClaim(
      readCookie(request, CLAIM_COOKIE),
      request.body,
      {
        ...context(request),
        origin: request.headers.origin,
      },
    );
    return reply
      .header('set-cookie', [
        hostCookie(SESSION_COOKIE, sessionToken, SESSION_COOKIE_MAX_AGE_S),
        hostCookie(CLAIM_COOKIE, '', 0),
      ])
      .header('cache-control', 'no-store')
      .redirect(landing, 303);
  });

  app.post('/api/auth/logout', async (request, reply) => {
    await auth.logout(readCookie(request, SESSION_COOKIE), request.body, {
      ...context(request),
      origin: request.headers.origin,
    });
    return reply
      .header('set-cookie', hostCookie(SESSION_COOKIE, '', 0))
      .header('cache-control', 'no-store')
      .redirect('/', 303);
  });
}

function html(reply: FastifyReply): FastifyReply {
  return reply.headers(PAGE_HEADERS).type('text/html; charset=utf-8');
}

/** `request.ip` is the client behind `TRUSTED_PROXIES` (WP 1-16c), else the socket's peer. */
export function context(request: FastifyRequest) {
  return {
    ip: request.ip,
    requestId: request.id,
    userAgent: request.headers['user-agent'] ?? null,
  };
}
