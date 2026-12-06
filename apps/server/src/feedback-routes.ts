// `/api/v1/findings/:id/feedback` on the main server (WP 1-38): one verdict per person and finding, and the verdicts
// on a finding. See feedback-service.ts for who may call it and what it does.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { context } from './auth-routes.ts';
import { SESSION_COOKIE } from './auth-service.ts';
import type { FeedbackService } from './feedback-service.ts';
import { readCookie } from './http-common.ts';

export type FeedbackPort = Pick<FeedbackService, 'record' | 'list'>;

/** A verdict and a reason of 500 characters fit in a few hundred bytes. */
const BODY_LIMIT = 4 * 1024;

export function addFeedbackRoutes(app: FastifyInstance, feedback: FeedbackPort): void {
  const token = (request: FastifyRequest) => readCookie(request, SESSION_COOKIE);
  const idOf = (request: FastifyRequest) => (request.params as { id: string }).id;

  app.get('/api/v1/findings/:id/feedback', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await feedback.list(token(request), idOf(request))),
  );

  app.post('/api/v1/findings/:id/feedback', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const out = await feedback.record(
      token(request),
      idOf(request),
      formOf(request),
      context(request),
    );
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
