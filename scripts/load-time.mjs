#!/usr/bin/env node
// Page-load timing of the simulator: navigation start to the loading screen gone ('Ready': flyable) and to
// window.__ready (terrain settled), with the time each boot phase took (Simulator.bootPhases).
//
//   node scripts/load-time.mjs [query] [--runs 3] [--dist] [--cpu-throttle N] [--cold]
//
//   query     e.g. "seed=42&scenario=cruise" (default "scenario=runway"); resume=0&hints=0 are added
//   --dist    serve the production build (run `npm run build` first) instead of the dev server
//   --profile CPU-profile the page's main thread over the last run's boot: functions by self and inclusive time,
//             all of it and from the 'Terrain' phase on
//   --shot    save a screenshot of each run as <path>-<run>.png (cold and warm loads of one view can be compared)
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
import { execSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dist' || argv[i] === '--cold' || argv[i] === '--profile') flags[argv[i].slice(2)] = true;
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
    const prof = flags.profile && run === runs - 1 ? await ctx.newCDPSession(p) : null;
    if (prof) { await prof.send('Profiler.enable'); await prof.send('Profiler.setSamplingInterval', { interval: 1000 }); await prof.send('Profiler.start'); }
    await p.goto(`http://127.0.0.1:${port}/index.html?${query}`, { waitUntil: 'commit' });
    await p.waitForFunction(() => window.__ready === true && !!window.__sim, null, { timeout: 300000 });
    const r = await p.evaluate(() => ({
      ready: performance.now(), boot: window.__bootStart, model: window.__terrainModel ?? null, phases: window.__sim.bootPhases,
      terrain: window.__sim.systems.terrain.initTiming ?? null, warmUp: window.__sim.warmUpMs, workers: window.__sim.systems.terrain.pool?.setupMs ?? [], jobs: window.__sim.systems.terrain.pool?.jobStats ?? {},
    }));
    if (prof) {
      const { profile } = await prof.send('Profiler.stop');
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      const name = (n) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('?')[0].split('/').slice(-2).join('/')}:${n.callFrame.lineNumber + 1}`;
      // Profile timestamps are microseconds on the trace clock; phases are page ms: aligned at the profile's end = now.
      const end = profile.endTime, nowMs = r.ready;
      const report = (fromMs, toMs, title) => {
        const self = new Map();
        let t = profile.startTime;
        profile.samples.forEach((id, i) => { t += profile.timeDeltas[i]; const pageMs = nowMs - (end - t) / 1000; if (pageMs >= fromMs && pageMs < toMs) self.set(id, (self.get(id) ?? 0) + profile.timeDeltas[i] / 1000); });
        const incl = new Map();
        const walk = (id) => { let v = self.get(id) ?? 0; for (const c of byId.get(id).children ?? []) v += walk(c); incl.set(id, v); return v; };
        walk(profile.nodes[0].id);
        const agg = (m) => { const a = new Map(); for (const [id, v] of m) { const k = name(byId.get(id)); a.set(k, (a.get(k) ?? 0) + v); } return [...a].sort((x, y) => y[1] - x[1]).slice(0, Number(flags.top ?? 22)).map(([k, v]) => `${v.toFixed(0).padStart(7)} ms  ${k}`).join('\n'); };
        console.log(`\n== main thread, ${title}\n-- self\n${agg(self)}\n-- inclusive\n${agg(incl)}`);
      };
      const terrainAt = r.phases.find((ph) => ph.label.startsWith('Terrain'))?.at ?? 0;
      const afterTerrain = r.phases[r.phases.findIndex((ph) => ph.label.startsWith('Terrain')) + 1]?.at ?? r.ready;
      report(r.boot.scriptAt, r.phases[0].at, 'the world build (script start to the first boot phase)');
      report(terrainAt, afterTerrain, 'the Terrain phase');
    }
    if (flags.shot) { await new Promise((res) => setTimeout(res, 2500)); await p.screenshot({ path: `${flags.shot}-${run + 1}.png` }); }
    // The browser's memory for this load: the resident sets of every process of this profile, summed, GB.
    let rss = 0;
    try {
      for (const line of execSync('ps -eo rss=,args=', { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')) if (line.includes(profile)) rss += Number(line.trim().split(/\s+/)[0]) || 0;
    } catch { /* no ps */ }
    const flyable = r.phases.at(-1).at;
    console.log(`run ${run + 1} (${run === 0 || flags.cold ? 'cold' : 'warm'}): script ${(r.boot.scriptAt / 1000).toFixed(2)} s  flyable ${(flyable / 1000).toFixed(2)} s  __ready ${(r.ready / 1000).toFixed(2)} s  memory ${(rss / 1048576).toFixed(1)} GB${errors.length ? `  ERRORS ${errors.join('; ')}` : ''}`);
    last = r;
    await ctx.close();
  }
  const rows = [['modules loaded, script starts', last.boot.scriptAt]];
  if (last.model) rows.push([`terrain model (${last.model.source}; stages ${(last.model.stages ?? []).join(", ") || "none"})`, last.model.totalMs]);
  rows.push(['world build in the constructor (main thread)', last.boot.worldBuildMs]);
  for (let i = 0; i + 1 < last.phases.length; i++) rows.push([last.phases[i].label, last.phases[i + 1].at - last.phases[i].at]);
  console.log('\nphase                                                        ms');
  for (const [label, ms] of rows) console.log(`${String(label).padEnd(58)} ${String(Math.round(ms)).padStart(6)}`);
  console.log(`\nterrain init: ${JSON.stringify(last.terrain)}  shader warm-up ${Math.round(last.warmUp)} ms  worker setups ${last.workers.map((m) => Math.round(m)).join(', ')} ms`);
  console.log(`worker jobs by __ready: ${Object.entries(last.jobs).map(([k, v]) => `${k} ${v.count} x ${(v.ms / v.count).toFixed(1)} ms (max ${Math.round(v.maxMs)}, total ${Math.round(v.ms)})`).join('; ')}`);
} finally {
  rmSync(profile, { recursive: true, force: true });
  await (server.close?.() ?? server.httpServer?.close());
}
process.exit(0);
