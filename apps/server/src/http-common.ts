// Shared HTTP pieces of the setup listener and the main server (WP 1-16b): form bodies, problem
// details (RFC 9457) or an HTML problem page for a browser, and request logs that record the path
// only. Two query strings carry one-time codes: the manifest callback and the OAuth callback.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PAGE_HEADERS, problemPage } from './setup-pages.ts';
import { SetupProblem } from './setup-service.ts';

export function wantsHtml(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').includes('text/html');
}

export function sendProblem(reply: FastifyReply, problem: SetupProblem): FastifyReply {
  if (problem.retryAfter !== null) reply.header('retry-after', String(problem.retryAfter));
  if (wantsHtml(reply.request)) {
    return reply
      .code(problem.status)
      .headers(PAGE_HEADERS)
      .type('text/html; charset=utf-8')
      .send(problemPage(problem.status, problem.code, problem.message));
  }
  return reply
    .code(problem.status)
    .header('cache-control', 'no-store')
    .type('application/problem+json')
    .send({
      type: 'about:blank',
      status: problem.status,
      code: problem.code,
      detail: problem.message,
      ...problem.extra,
    });
}

/** Use with `disableRequestLogging: true`. A route's own `logLevel` still applies. */
export function addPathOnlyLogging(app: FastifyInstance): void {
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        // Not `req`/`res`: Fastify's serializers would rebuild those from the full URL.
        http: {
          method: request.method,
          path: request.url.split('?')[0],
          // The client behind TRUSTED_PROXIES on the main server; the socket's peer otherwise.
          remoteAddress: request.ip,
          statusCode: reply.statusCode,
        },
        responseTime: reply.elapsedTime,
      },
      'request completed',
    );
  });
}

export function addFormParser(app: FastifyInstance): void {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );
}

/** SetupProblem as itself, a client error as `invalid_request`, anything else logged and hidden. */
export function addProblemHandler(app: FastifyInstance, what: string): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof SetupProblem) return sendProblem(reply, error);
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return sendProblem(reply, new SetupProblem(status, 'invalid_request', 'Bad request.'));
    }
    request.log.error({ err: error }, `${what} request failed`);
    return sendProblem(
      reply,
      new SetupProblem(500, 'internal', 'The request failed; see the app log.'),
    );
  });
}

/** The value of one cookie, or undefined. Only the first occurrence counts. */
export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/** A `__Host-` cookie: Secure, Path=/, no Domain; HttpOnly and SameSite=Lax always. */
export function hostCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}
