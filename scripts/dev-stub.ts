// `pnpm dev:stub`: a scripted model server on this machine, so the stack and the pipeline run with no
// key and no network (WP 1-21). Add it as a `local` provider: `http://host.docker.internal:<port>`
// from the Compose stack, or `http://127.0.0.1:<port>` for a native run. Every request is printed.
import { startStubProvider } from '../packages/testkit/src/stub-provider.ts';

const port = Number(process.env['STUB_PORT'] ?? 11500);
const host = process.env['STUB_HOST'] ?? '127.0.0.1';
const stub = await startStubProvider({ port, host, key: process.env['STUB_KEY'] ?? null });
process.stdout.write(`stub provider listening on ${stub.url}\n`);
process.stdout.write('add it as a `local` provider (a base URL, no key; or STUB_KEY for one)\n');
let seen = 0;
const timer = setInterval(() => {
  for (const request of stub.requests.slice(seen)) {
    process.stdout.write(`${request.method} ${request.path} ${request.route} ${request.mode}\n`);
  }
  seen = stub.requests.length;
}, 500);
const stop = async () => {
  clearInterval(timer);
  await stub.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
