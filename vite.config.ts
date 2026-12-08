import { defineConfig, type Plugin } from 'vite';
import { availableParallelism } from 'node:os';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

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
 * A hash of the source the seeded world is built from: `src/world/terrain/heightfield.ts` and every module it
 * imports for its values, on through theirs (type-only imports are left out: they change no world). It is the key of
 * the browser's cache of the build's stages (src/world/terrain/macroCache.ts): an entry stored under another hash is
 * not used, so a change to the terrain code is never drawn from a world an older build worked out, and a change
 * elsewhere (the aircraft, the fauna, the water's drawing) does not throw the stages away. The production build has it
 * as the constant __TERRAIN_CODE__; the dev server answers /__terrain-code with the hash of the files as they are now
 * (they change under a running server), which main.ts asks for at each load.
 */
function terrainCode(): string {
  const exists = (p: string): boolean => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const seen = new Map<string, Buffer>();
  const todo = [resolve(import.meta.dirname, 'src/world/terrain/heightfield.ts')];
  const importRe = /^(?:import|export)\s+(type\s+)?([^;]*?)\s*from\s+['"]([^'"]+)['"]|^import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gms;
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    const text = readFileSync(file);
    seen.set(file, text);
    for (const m of text.toString('utf8').matchAll(importRe)) {
      const spec = m[3] ?? m[4] ?? m[5];
      if (!spec || !spec.startsWith('.') || m[1]) continue;
      // (A list of names all marked `type` is a type-only import too.)
      const names = (m[2] ?? '').trim();
      if (names.startsWith('{') && names.replace(/[{}]/g, '').split(',').map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith('type '))) continue;
      const base = resolve(dirname(file), spec);
      const hit = [`${base}.ts`, resolve(base, 'index.ts'), base, `${base}.js`, `${base}.json`].find(exists);
      if (hit) todo.push(hit);
    }
  }
  const h = createHash('sha256');
  for (const file of [...seen.keys()].sort()) h.update(file.slice(import.meta.dirname.length)).update(seen.get(file)!);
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
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['**/node_modules/**', ...slowTests],
    environment: 'node',
    // Test files run at once: three eighths of the machine's threads, 12 at most. With one per thread (vitest's
    // default: 32 here) the files that build seeded worlds slow each other three to four times over and ran past
    // their time limits; 12 finish the suite in the same wall time (it is as long as its longest file) on two thirds
    // of the CPU time. Measured 2026-12-08: 54 tests failed at 32, 9 at 12.
    maxWorkers: Math.max(1, Math.min(12, Math.ceil((availableParallelism() * 3) / 8))),
    // (The 5 s and 10 s defaults were overrun by a few seconds under the suite's own load.)
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
