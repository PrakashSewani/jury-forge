// `/api/v1/providers` on the main server (provider-model-discovery §7; WP 1-19-2). Owner only, with
// the session cookie; a change also needs the exact Origin and the session's CSRF token, which a
// JSON client may send as the `csrf` field or the `x-csrf-token` header. Answers are JSON, never a
// key, and never cached. See provider-service.ts for what each call does.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { context } from './auth-routes.ts';
import { SESSION_COOKIE } from './auth-service.ts';
import { readCookie } from './http-common.ts';
import type { ProbeService } from './probe-service.ts';
import type { ProviderService } from './provider-service.ts';

export type ProviderPort = Pick<
  ProviderService,
  'list' | 'detail' | 'models' | 'add' | 'verify' | 'refresh' | 'patch' | 'remove'
>;

export type ProbePort = Pick<ProbeService, 'probe' | 'history'>;

/** A key and a name fit in a few hundred bytes. */
const BODY_LIMIT = 8 * 1024;

export function addProviderRoutes(app: FastifyInstance, providers: ProviderPort): void {
  const token = (request: FastifyRequest) => readCookie(request, SESSION_COOKIE);
  const idOf = (request: FastifyRequest) => (request.params as { id: string }).id;
  const opts = { bodyLimit: BODY_LIMIT };

  app.get('/api/v1/providers', async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await providers.list(token(request))),
  );

  app.post('/api/v1/providers', opts, async (request, reply) => {
    const created = await providers.add(token(request), formOf(request), context(request));
    return reply.code(201).header('cache-control', 'no-store').send(created);
  });

  app.get('/api/v1/providers/:id', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await providers.detail(token(request), idOf(request))),
  );

  app.get('/api/v1/providers/:id/models', async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(await providers.models(token(request), idOf(request))),
  );

  app.post('/api/v1/providers/:id/verify', opts, async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(
        await providers.verify(token(request), idOf(request), formOf(request), context(request)),
      ),
  );

  app.post('/api/v1/providers/:id/refresh', opts, async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(
        await providers.refresh(token(request), idOf(request), formOf(request), context(request)),
      ),
  );

  app.patch('/api/v1/providers/:id', opts, async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(
        await providers.patch(token(request), idOf(request), formOf(request), context(request)),
      ),
  );

  app.delete('/api/v1/providers/:id', opts, async (request, reply) =>
    reply
      .header('cache-control', 'no-store')
      .send(
        await providers.remove(token(request), idOf(request), formOf(request), context(request)),
      ),
  );
}

/** The body, with the CSRF token from the `x-csrf-token` header when the body has none. */
function formOf(request: FastifyRequest): { body: unknown; origin: string | undefined } {
  const header = request.headers['x-csrf-token'];
  const body = request.body;
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};
  const merged =
    typeof header === 'string' && !('csrf' in record) ? { ...record, csrf: header } : request.body;
  return { body: merged, origin: request.headers.origin };
}

/**
 * The probe routes (WP 1-19a-2). The model is named by the provider's own id, percent-encoded in the
 * path (`deepseek%2Fdeepseek-v4`, `llama3.1%3A8b`): ids contain slashes and colons.
 */
export function addProbeRoutes(app: FastifyInstance, probes: ProbePort): void {
  const token = (request: FastifyRequest) => readCookie(request, SESSION_COOKIE);
  const params = (request: FastifyRequest) => request.params as { id: string; modelId: string };
  app.post(
    '/api/v1/providers/:id/models/:modelId/probe',
    { bodyLimit: BODY_LIMIT },
    async (request, reply) => {
      const { id, modelId } = params(request);
      const answer = await probes.probe(
        token(request),
        id,
        modelId,
        formOf(request),
        context(request),
      );
      return reply
        .code(answer.started ? 202 : 200)
        .header('cache-control', 'no-store')
        .send(answer);
    },
  );
  app.get('/api/v1/providers/:id/models/:modelId/probes', async (request, reply) => {
    const { id, modelId } = params(request);
    return reply
      .header('cache-control', 'no-store')
      .send(await probes.history(token(request), id, modelId));
  });
}
