// `/api/v1/sessions` on the main server (WP 1-42): the list and one session. See sessions-service.ts.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { SESSION_COOKIE } from './auth-service.ts';
import { readCookie } from './http-common.ts';
import type { SessionsService } from './sessions-service.ts';

export type SessionsPort = Pick<SessionsService, 'list' | 'detail'>;

export function addSessionRoutes(app: FastifyInstance, sessions: SessionsPort): void {
  const token = (request: FastifyRequest) => readCookie(request, SESSION_COOKIE);
  app.get('/api/v1/sessions', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await sessions.list(token(request), request.query as Record<string, unknown>)),
  );
  app.get('/api/v1/sessions/:id', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await sessions.detail(token(request), (request.params as { id: string }).id)),
  );
}
