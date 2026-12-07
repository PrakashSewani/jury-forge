// Serves the built web app (WP 1-40; ADR-0026: a React SPA served by `app`). Every file is read once at start into a
// map keyed by its path under the web root, and a request is answered only from that map: a path is never joined
// to a directory, so nothing outside the build can be reached whatever the request says. Paths that are not a
// file and have no extension are client routes and get the app's index page.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';

/** The app loads its own script, style, and data from its own origin and from nowhere else (security.md). */
export const WEB_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "form-action 'self' https://github.com",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const WEB_BASE = '/app';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export interface WebFile {
  bytes: Buffer;
  type: string;
}
export type WebAssets = ReadonlyMap<string, WebFile>;

/** Reads the build at `root`; null when it holds no index page (the image was built without the web app). */
export function loadWebAssets(root: string): WebAssets | null {
  const files = new Map<string, WebFile>();
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const key = prefix === '' ? name : posix.join(prefix, name);
      if (statSync(full).isDirectory()) walk(full, key);
      else {
        files.set(key, {
          bytes: readFileSync(full),
          type: TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
        });
      }
    }
  };
  try {
    walk(root, '');
  } catch {
    return null;
  }
  return files.has('index.html') ? files : null;
}

function send(reply: FastifyReply, file: WebFile, cache: string): FastifyReply {
  return reply
    .header('content-security-policy', WEB_CSP)
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer')
    .header('cache-control', cache)
    .type(file.type)
    .send(file.bytes);
}

export function addWebRoutes(app: FastifyInstance, assets: WebAssets | null): void {
  app.get(WEB_BASE, async (_request, reply) => reply.redirect(`${WEB_BASE}/`));
  app.get(`${WEB_BASE}/*`, async (request, reply) => {
    const index = assets?.get('index.html');
    if (assets === undefined || assets === null || index === undefined) {
      return reply
        .code(404)
        .header('cache-control', 'no-store')
        .type('text/plain; charset=utf-8')
        .send('The web app is not in this build. The setup pages at /setup still work.');
    }
    const path = (request.params as { '*': string })['*'];
    let key: string;
    try {
      key = decodeURIComponent(path);
    } catch {
      return reply.code(400).type('text/plain; charset=utf-8').send('Bad request.');
    }
    const file = assets.get(key);
    // Built assets carry a hash of their content in their name, so they never change under that name.
    if (file !== undefined && key !== 'index.html') {
      return send(
        reply,
        file,
        key.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    }
    // A path with an extension that is not in the build is a missing file, not a page of the app.
    if (extname(key) !== '') {
      return reply
        .code(404)
        .header('cache-control', 'no-store')
        .type('text/plain; charset=utf-8')
        .send('Not found.');
    }
    return send(reply, index, 'no-store');
  });
}
