import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addWebRoutes, loadWebAssets, WEB_CSP } from './web-static.ts';

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'jf-web-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(root, 'assets', 'index-abc.js'), 'export {}');
  writeFileSync(join(root, 'assets', 'style-abc.css'), 'a{}');
  writeFileSync(join(root, 'favicon.svg'), '<svg/>');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const serve = (assets: ReturnType<typeof loadWebAssets>) => {
  const app = Fastify();
  addWebRoutes(app, assets);
  return app;
};

describe('loadWebAssets', () => {
  it('reads every file under the root, by its path', () => {
    expect([...(loadWebAssets(root) ?? new Map()).keys()].sort()).toEqual([
      'assets/index-abc.js',
      'assets/style-abc.css',
      'favicon.svg',
      'index.html',
    ]);
  });
  it('is null when there is no build, or no index page', () => {
    expect(loadWebAssets(join(root, 'nothing'))).toBeNull();
    const empty = mkdtempSync(join(tmpdir(), 'jf-empty-'));
    try {
      expect(loadWebAssets(empty)).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('the web routes', () => {
  it('serves the index page for the app and for a client route, never cached', async () => {
    const app = serve(loadWebAssets(root));
    for (const url of ['/app/', '/app/sessions', '/app/sessions/some-id', '/app/providers/x/y']) {
      const res = await app.inject(url);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toContain('<title>app</title>');
    }
    const bare = await app.inject('/app');
    expect(bare.statusCode).toBe(302);
    expect(bare.headers['location']).toBe('/app/');
  });

  it('serves built assets with their type, and a year of caching only under assets/', async () => {
    const app = serve(loadWebAssets(root));
    const js = await app.inject('/app/assets/index-abc.js');
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await app.inject('/app/assets/style-abc.css')).headers['content-type']).toBe(
      'text/css; charset=utf-8',
    );
    const icon = await app.inject('/app/favicon.svg');
    expect(icon.headers['content-type']).toBe('image/svg+xml');
    expect(icon.headers['cache-control']).toBe('no-cache');
  });

  it('puts the strict policy and the hardening headers on everything it serves', async () => {
    const app = serve(loadWebAssets(root));
    for (const url of ['/app/', '/app/assets/index-abc.js', '/app/favicon.svg']) {
      const res = await app.inject(url);
      expect(res.headers['content-security-policy']).toBe(WEB_CSP);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
    expect(WEB_CSP).toContain("default-src 'none'");
    expect(WEB_CSP).toContain("script-src 'self'");
    expect(WEB_CSP).not.toContain('unsafe-inline');
    expect(WEB_CSP).not.toContain('unsafe-eval');
    expect(WEB_CSP).toContain("frame-ancestors 'none'");
  });

  it('says a missing file is missing, rather than answering it with the page', async () => {
    const app = serve(loadWebAssets(root));
    for (const url of ['/app/assets/nope.js', '/app/robots.txt', '/app/a/b.png']) {
      expect((await app.inject(url)).statusCode).toBe(404);
    }
  });

  it('cannot be made to read outside the build: the path is a key, never a file name', async () => {
    const app = serve(loadWebAssets(root));
    for (const url of [
      '/app/..%2f..%2fetc%2fpasswd',
      '/app/%2e%2e/%2e%2e/etc/passwd',
      '/app/assets/..%2f..%2findex.html%00.js',
      '/app/....//....//etc/passwd',
    ]) {
      const res = await app.inject(url);
      expect(res.body).not.toContain('root:');
      // A traversal is a path the build does not have: the page for no extension, 404 for one.
      expect([200, 404]).toContain(res.statusCode);
    }
    expect((await app.inject('/app/%E0%A4%A')).statusCode).toBe(400);
  });

  it('says so, and points at setup, when the image has no web build', async () => {
    const app = serve(null);
    const res = await app.inject('/app/');
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('/setup');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
