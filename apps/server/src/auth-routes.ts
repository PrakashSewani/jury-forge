// The sign-in routes on the main server, behind Caddy on the stored origin (WP 1-16b). The main
// server's `Host` pinning applies to all of them (ADR-0021), so the cookies and redirects are only
// ever for the stored origin. See auth-service.ts for the flow.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  type AuthService,
  CLAIM_COOKIE,
  CLAIM_COOKIE_MAX_AGE_S,
  SESSION_COOKIE,
  SESSION_COOKIE_MAX_AGE_S,
} from './auth-service.ts';
import { hostCookie, readCookie, wantsHtml } from './http-common.ts';
import { claimConfirmPage, homePage, PAGE_HEADERS } from './setup-pages.ts';

export type AuthPort = Pick<
  AuthService,
  'startLogin' | 'callback' | 'confirmClaim' | 'session' | 'csrfForSession' | 'logout'
>;

export function addAuthRoutes(app: FastifyInstance, auth: AuthPort): void {
  app.get('/', async (request, reply) => {
    const token = readCookie(request, SESSION_COOKIE);
    const session = await auth.session(token);
    return html(reply).send(
      homePage(
        session === null || token === undefined
          ? null
          : { login: session.user.login, csrf: auth.csrfForSession(token) },
      ),
    );
  });

  app.get('/api/auth/session', async (request, reply) => {
    const session = await auth.session(readCookie(request, SESSION_COOKIE));
    reply.header('cache-control', 'no-store');
    if (session === null) return reply.code(401).send({ code: 'not_signed_in' });
    const { user } = session;
    return reply.send({
      user: {
        login: user.login,
        name: user.name,
        avatar_url: user.avatarUrl,
        github_id: user.githubId,
      },
    });
  });

  app.get('/api/auth/github', async (_request, reply) => {
    const { authorize_url: url } = await auth.startLogin();
    return reply.header('cache-control', 'no-store').redirect(url, 302);
  });

  app.get('/api/auth/github/callback', async (request, reply) => {
    const result = await auth.callback(request.query, context(request));
    if (result.kind === 'session') {
      return reply
        .header(
          'set-cookie',
          hostCookie(SESSION_COOKIE, result.sessionToken, SESSION_COOKIE_MAX_AGE_S),
        )
        .header('cache-control', 'no-store')
        .redirect('/', 303);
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
      .redirect('/', 303);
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

function context(request: FastifyRequest) {
  return {
    ip: request.socket.remoteAddress ?? 'unknown',
    requestId: request.id,
    userAgent: request.headers['user-agent'] ?? null,
  };
}
