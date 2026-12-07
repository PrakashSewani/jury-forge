// Serves the built web app on its own, for the browser tests (apps/web/e2e): the same handler and headers the
// `app` uses, so the tests run under the real content security policy. The tests answer the API themselves.
// Usage: node apps/server/src/serve-web.ts [port]   (run `pnpm --filter @jury-forge/web build` first)

import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { addWebRoutes, loadWebAssets } from './web-static.ts';

const root = fileURLToPath(new URL('../../web/dist', import.meta.url));
const assets = loadWebAssets(root);
if (assets === null) {
  console.error('apps/web/dist has no build: run `pnpm --filter @jury-forge/web build` first.');
  process.exit(1);
}
const app = Fastify();
addWebRoutes(app, assets);
const port = Number(process.argv[2] ?? 4173);
await app.listen({ host: '127.0.0.1', port });
process.stdout.write(`web app on http://127.0.0.1:${port}/app/\n`);
