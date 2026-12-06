// The owner's origin move on the main server (ADR-0039; WP 1-16d; see origin-move-service.ts).
// `POST /api/setup/origin/move` needs the owner's session, the exact Origin, the session's CSRF
// token, and a fresh re-authentication (`POST /api/auth/reauth`). On success every session has
// ended, so the response clears the cookie and shows what is left to do on GitHub: a browser gets a
// page (the old host stops answering at once: `Host` is pinned to the new origin), a client gets
// JSON.

import type { FastifyInstance } from 'fastify';
import { context } from './auth-routes.ts';
import { type AuthService, SESSION_COOKIE } from './auth-service.ts';
import { hostCookie, readCookie, wantsHtml } from './http-common.ts';
import type { OriginMover } from './origin-move-service.ts';
import { originMovedPage, PAGE_HEADERS } from './setup-pages.ts';

export type OriginMovePort = Pick<OriginMover, 'move'>;

export function addOriginMoveRoutes(
  app: FastifyInstance,
  auth: Pick<AuthService, 'requireFreshOwner'>,
  mover: OriginMovePort,
): void {
  app.post('/api/setup/origin/move', async (request, reply) => {
    const session = await auth.requireFreshOwner(readCookie(request, SESSION_COOKIE), {
      body: request.body,
      origin: request.headers.origin,
    });
    const result = await mover.move(request.body, session, context(request));
    reply
      .header('set-cookie', hostCookie(SESSION_COOKIE, '', 0))
      .header('cache-control', 'no-store');
    if (wantsHtml(request)) {
      return reply
        .headers(PAGE_HEADERS)
        .type('text/html; charset=utf-8')
        .send(originMovedPage(result));
    }
    return reply.send(result);
  });
}
