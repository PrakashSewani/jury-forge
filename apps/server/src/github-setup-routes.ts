// The owner's GitHub setup routes and the webhook receiver on the main server (WP 1-16c; see
// github-setup-service.ts). All of them are behind `Host` pinning (ADR-0021).
//
// - `GET /api/setup/installations`, `POST /api/setup/installation`;
// - `GET` and `POST /api/setup/webhook-test`;
// - `POST /api/webhooks/github`: JSON only, read as raw bytes so the signature is checked over
//   exactly what GitHub signed, up to 25 MB. It needs no session: the signature is the
//   authentication.
// The owner routes need the owner's session; a POST also needs the exact Origin and the session's
// CSRF token (security.md §5). A browser form gets a 303 back to `/`.

import { hostOf, WEBHOOK_PATH } from '@jury-forge/domain';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { context } from './auth-routes.ts';
import { type AuthService, SESSION_COOKIE } from './auth-service.ts';
import { type GithubSetup, type OwnerContext, WEBHOOK_BODY_LIMIT } from './github-setup-service.ts';
import { readCookie, wantsHtml } from './http-common.ts';
import { SetupProblem } from './setup-service.ts';

export type GithubSetupPort = Pick<
  GithubSetup,
  'installations' | 'selectInstallation' | 'requestWebhookTest' | 'webhookStatus' | 'receiveWebhook'
>;

export function addGithubSetupRoutes(
  app: FastifyInstance,
  auth: Pick<AuthService, 'requireOwner'>,
  github: GithubSetupPort,
): void {
  const owner = async (request: FastifyRequest, form: boolean): Promise<OwnerContext> => {
    const session = await auth.requireOwner(
      readCookie(request, SESSION_COOKIE),
      form ? { body: request.body, origin: request.headers.origin } : undefined,
    );
    const { ip, requestId } = context(request);
    return { ip, requestId, userId: session.user.userId };
  };

  app.get('/api/setup/installations', async (request, reply) => {
    await owner(request, false);
    return noStore(reply).send(await github.installations());
  });

  app.post('/api/setup/installation', async (request, reply) => {
    const selected = await github.selectInstallation(request.body, await owner(request, true));
    if (wantsHtml(request)) return noStore(reply).redirect('/', 303);
    return noStore(reply).send({ selected });
  });

  app.get('/api/setup/webhook-test', async (request, reply) => {
    await owner(request, false);
    return noStore(reply).send(await github.webhookStatus());
  });

  app.post('/api/setup/webhook-test', async (request, reply) => {
    const requested = await github.requestWebhookTest(await owner(request, true));
    if (wantsHtml(request)) return noStore(reply).redirect('/', 303);
    return noStore(reply).code(202).send(requested);
  });

  // Raw bytes for the signature, in a scope of its own so the other routes keep the JSON parser.
  app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT },
      (_request, body, done) => done(null, body),
    );
    scope.post(WEBHOOK_PATH, { bodyLimit: WEBHOOK_BODY_LIMIT }, async (request, reply) => {
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === 'string' ? value : undefined;
      };
      // Only this scope's JSON parser yields a Buffer; any other media type is refused.
      if (!Buffer.isBuffer(request.body)) {
        throw new SetupProblem(415, 'unsupported_media_type', 'GitHub webhooks are JSON.');
      }
      const raw = request.body;
      const { counted, duplicate, ignored } = await github.receiveWebhook(
        raw,
        {
          signature: header('x-hub-signature-256'),
          delivery: header('x-github-delivery'),
          event: header('x-github-event'),
          // Already pinned to the origin's host by the onRequest hook.
          host: hostOf(request.headers.host ?? '') ?? '',
        },
        context(request),
      );
      return noStore(reply)
        .code(202)
        .send({ accepted: true, self_test: counted, duplicate, ignored });
    });
  });
}

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}
