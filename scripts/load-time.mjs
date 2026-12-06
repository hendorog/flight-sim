#!/usr/bin/env node
// Page-load timing of the simulator: navigation start to the loading screen gone ('Ready': flyable) and to
// window.__ready (terrain settled), with the time each boot phase took (Simulator.bootPhases).
//
//   node scripts/load-time.mjs [query] [--runs 3] [--dist] [--cpu-throttle N] [--cold]
//
//   query     e.g. "seed=42&scenario=cruise" (default "scenario=runway"); resume=0&hints=0 are added
//   --dist    serve the production build (run `npm run build` first) instead of the dev server
//   --cold    a fresh browser profile each run (no IndexedDB terrain model, no HTTP cache); default: the first run
//             is cold and the later ones reuse the profile (warm)
// Prints one line per run and the phase table of the last run.
import { createServer, preview } from 'vite';
import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dist' || argv[i] === '--cold') flags[argv[i].slice(2)] = true;
  else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
  else positional.push(argv[i]);
}
const query = `${positional[0] ?? 'scenario=runway'}&resume=0&hints=0`;
const runs = Number(flags.runs ?? 3);
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const server = flags.dist
  ? await preview({ root, logLevel: 'error', preview: { port, strictPort: true, host: '127.0.0.1' } })
  : await (await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null } })).listen();
const args = ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-unsafe-webgpu'];
let profile = mkdtempSync(join(tmpdir(), 'fs-load-'));
let last = null;
try {
  for (let run = 0; run < runs; run++) {
    if (flags.cold && run > 0) { rmSync(profile, { recursive: true, force: true }); profile = mkdtempSync(join(tmpdir(), 'fs-load-')); }
    const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, args, viewport: { width: 1600, height: 900 } });
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    if (flags['cpu-throttle']) { const cdp = await ctx.newCDPSession(p); await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(flags['cpu-throttle']) }); }
    await p.goto(`http://127.0.0.1:${port}/index.html?${query}`, { waitUntil: 'commit' });
    await p.waitForFunction(() => window.__ready === true && !!window.__sim, null, { timeout: 300000 });
    const r = await p.evaluate(() => ({
      ready: performance.now(), boot: window.__bootStart, model: window.__terrainModel ?? null, phases: window.__sim.bootPhases,
      terrain: window.__sim.systems.terrain.initTiming ?? null, warmUp: window.__sim.warmUpMs,
    }));
    const flyable = r.phases.at(-1).at;
    console.log(`run ${run + 1} (${run === 0 || flags.cold ? 'cold' : 'warm'}): script ${(r.boot.scriptAt / 1000).toFixed(2)} s  flyable ${(flyable / 1000).toFixed(2)} s  __ready ${(r.ready / 1000).toFixed(2)} s${errors.length ? `  ERRORS ${errors.join('; ')}` : ''}`);
    last = r;
    await ctx.close();
  }
  const rows = [['modules loaded, script starts', last.boot.scriptAt]];
  if (last.model) rows.push([`terrain model (${last.model.source})`, last.model.totalMs]);
  rows.push(['world build in the constructor (main thread)', last.boot.worldBuildMs]);
  for (let i = 0; i + 1 < last.phases.length; i++) rows.push([last.phases[i].label, last.phases[i + 1].at - last.phases[i].at]);
  console.log('\nphase                                                        ms');
  for (const [label, ms] of rows) console.log(`${String(label).padEnd(58)} ${String(Math.round(ms)).padStart(6)}`);
  console.log(`\nterrain init: ${JSON.stringify(last.terrain)}  shader warm-up ${Math.round(last.warmUp)} ms`);
} finally {
  rmSync(profile, { recursive: true, force: true });
  await (server.close?.() ?? server.httpServer?.close());
}
process.exit(0);
