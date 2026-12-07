// `/api/v1/reviewer` and `/api/v1/settings` on the main server (WP 1-43). See reviewer-service.ts.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { context } from './auth-routes.ts';
import { SESSION_COOKIE } from './auth-service.ts';
import { readCookie } from './http-common.ts';
import type { ReviewerService } from './reviewer-service.ts';

export type ReviewerPort = Pick<
  ReviewerService,
  'read' | 'save' | 'settings' | 'saveSettings' | 'tryStart' | 'tryRead'
>;

/** Instructions are at most a few thousand characters. */
const BODY_LIMIT = 24 * 1024;

export function addReviewerRoutes(app: FastifyInstance, reviewer: ReviewerPort): void {
  const token = (request: FastifyRequest) => readCookie(request, SESSION_COOKIE);
  const opts = { bodyLimit: BODY_LIMIT };

  app.get('/api/v1/reviewer', async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await reviewer.read(token(request))),
  );
  app.put('/api/v1/reviewer', opts, async (request, reply) => {
    const out = await reviewer.save(token(request), formOf(request), context(request));
    return reply
      .code(out.changed ? 201 : 200)
      .header('cache-control', 'no-store')
      .send(out);
  });
  app.post('/api/v1/reviewer/try', opts, async (request, reply) =>
    reply
      .code(202)
      .header('cache-control', 'no-store')
      .send(await reviewer.tryStart(token(request), formOf(request), context(request))),
  );
  app.get('/api/v1/reviewer/try/:id', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await reviewer.tryRead(token(request), (request.params as { id: string }).id)),
  );
  app.get('/api/v1/settings', async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await reviewer.settings(token(request))),
  );
  app.put('/api/v1/settings', opts, async (request, reply) => {
    const out = await reviewer.saveSettings(token(request), formOf(request), context(request));
    return reply
      .code(out.changed ? 201 : 200)
      .header('cache-control', 'no-store')
      .send(out);
  });
}

function formOf(request: FastifyRequest): { body: unknown; origin: string | undefined } {
  const header = request.headers['x-csrf-token'];
  const body = request.body;
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};
  const merged =
    typeof header === 'string' && !('csrf' in record) ? { ...record, csrf: header } : request.body;
  return { body: merged, origin: request.headers.origin };
}
