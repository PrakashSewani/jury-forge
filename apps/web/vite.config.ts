import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The SPA is served by the `app` under /app/ (WP 1-40). The API is the same origin's /api, so in
// development it is proxied to a running app (JURY_FORGE_API, default http://127.0.0.1:8080).
export default defineConfig({
  base: '/app/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    target: 'es2024',
    sourcemap: false,
    // The strict CSP forbids inline script and style, so nothing is inlined.
    assetsInlineLimit: 0,
    cssCodeSplit: false,
  },
  server: {
    proxy: {
      '/api': process.env['JURY_FORGE_API'] ?? 'http://127.0.0.1:8080',
      '/setup': process.env['JURY_FORGE_API'] ?? 'http://127.0.0.1:8080',
    },
  },
  preview: { port: 4173, strictPort: true },
});
