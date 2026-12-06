import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Multi-page: index.html is the simulator; dev/*.html are per-module visual harness pages.
const devPages = Object.fromEntries(
  readdirSync(resolve(import.meta.dirname, 'dev'))
    .filter((f) => f.endsWith('.html'))
    .map((f) => [`dev_${f.replace('.html', '')}`, resolve(import.meta.dirname, 'dev', f)]),
);

// FS_TEST_FAST=1 (npm run test:fast): leave out the slow test files (tests/slow-tests.txt, mostly long simulated
// flights), for quick runs while working on something they do not touch. The plain run keeps everything.
const slowTests = process.env.FS_TEST_FAST
  ? readFileSync(resolve(import.meta.dirname, 'tests/slow-tests.txt'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
  : [];

/**
 * A hash of the source the seeded world is built from (src/world and src/core, every file): the key of the browser's
 * cache of the build's stages (src/world/terrain/macroCache.ts). An entry stored under another hash is not used, so a
 * change to the terrain code is never drawn from a world an older build worked out. The production build has it as
 * the constant __TERRAIN_CODE__; the dev server answers /__terrain-code with the hash of the files as they are now
 * (they change under a running server), which main.ts asks for at each load.
 */
function terrainCode(): string {
  const h = createHash('sha256');
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = resolve(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|js|json|glsl)$/.test(e.name)) h.update(e.name).update(readFileSync(p));
    }
  };
  walk(resolve(import.meta.dirname, 'src/world'));
  walk(resolve(import.meta.dirname, 'src/core'));
  return h.digest('hex').slice(0, 20);
}
const terrainCodePlugin: Plugin = {
  name: 'terrain-code',
  config: (_c, env) => ({ define: { __TERRAIN_CODE__: JSON.stringify(env.command === 'build' ? terrainCode() : '') } }),
  configureServer(server) {
    server.middlewares.use('/__terrain-code', (_req, res) => {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Cache-Control', 'no-store');
      res.end(terrainCode());
    });
  },
};

export default defineConfig({
  plugins: [terrainCodePlugin],
  build: {
    target: 'es2022',
    // The largest chunk is three.js itself (~590 kB minified, ~150 kB gzip); nothing to split there.
    chunkSizeWarningLimit: 700,
    rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html'), ...devPages } },
  },
  test: { include: ['tests/**/*.test.ts', 'src/**/*.test.ts'], exclude: ['**/node_modules/**', ...slowTests], environment: 'node' },
});
