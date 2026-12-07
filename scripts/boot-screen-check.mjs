#!/usr/bin/env node
// The loading screen over a whole load: does the bar keep moving (through the seconds the page's main thread is
// blocked building a seeded world too), does it ever go back, and how close was the time it promised?
//
//   node scripts/boot-screen-check.mjs [query] [--runs 3] [--dist] [--frames <dir>]
//
// The first run is a fresh browser profile (nothing cached, no load history); later runs reuse it. The page is
// recorded with the DevTools screencast (frames come from the compositor, so they keep coming while the page is
// busy) and the bar's length is read off each frame. --frames keeps the frames as <dir>/run<N>-<ms>.jpg.
// Prints, per run: the estimate made at the start against the time it took, the longest time the bar stood still,
// whether it went back, and the bar's fraction second by second. Exits 1 on a bar that went back or stood still
// for more than 3 s before the load was over.
import { createServer, preview } from 'vite';
import { chromium } from 'playwright-core';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dist') flags.dist = true;
  else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
  else positional.push(argv[i]);
}
const query = `${positional[0] ?? 'scenario=runway'}&resume=0&hints=0`;
const runs = Number(flags.runs ?? 3);
if (flags.frames) mkdirSync(flags.frames, { recursive: true });
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const server = flags.dist
  ? await preview({ root, logLevel: 'error', preview: { port, strictPort: true, host: '127.0.0.1' } })
  : await (await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null } })).listen();
const args = ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-unsafe-webgpu'];
const profile = mkdtempSync(join(tmpdir(), 'fs-bootscreen-'));
const W = 1600, H = 900;
let failed = false;
try {
  for (let run = 0; run < runs; run++) {
    const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, args, viewport: { width: W, height: H } });
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    const cdp = await ctx.newCDPSession(p);
    const frames = [];
    cdp.on('Page.screencastFrame', (f) => {
      frames.push({ t: f.metadata.timestamp * 1000, data: f.data });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 6 });
    const wall0 = Date.now();
    await p.goto(`http://127.0.0.1:${port}/index.html?${query}`, { waitUntil: 'commit' });
    await p.waitForFunction(() => !!window.__sim && window.__sim.bootPhases.some((ph) => ph.label === 'Ready'), null, { timeout: 300000 });
    const r = await p.evaluate(() => ({ estimate: window.__bootEstimate, phases: window.__sim.bootPhases, origin: performance.timeOrigin, history: localStorage.getItem('fs.bootTimes') }));
    await new Promise((res) => setTimeout(res, 800));
    await cdp.send('Page.stopScreencast');
    const flyable = r.phases.at(-1).at;
    // The bar's length in each frame, read in a scratch page: the track is 420 px wide at the centre; the fill is
    // the only bright blue there.
    const reader = await ctx.newPage();
    const fractions = await reader.evaluate(async ({ list, W, H }) => {
      const out = [];
      const c = new OffscreenCanvas(W, H);
      const g = c.getContext('2d', { willReadFrequently: true });
      for (const data of list) {
        const img = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob());
        g.drawImage(img, 0, 0, W, H);
        const x0 = W / 2 - 210, y0 = Math.round(H * 0.35), y1 = Math.round(H * 0.75);
        const px = g.getImageData(x0, y0, 420, y1 - y0).data;
        let best = 0;
        for (let y = 0; y < y1 - y0; y++) {
          let n = 0;
          for (let x = 0; x < 420; x++) { const i = (y * 420 + x) * 4; if (px[i + 2] > 215 && px[i + 1] > 160 && px[i + 2] - px[i] > 40) n = x + 1; else if (x > n + 6) break; }
          if (n > best) best = n;
        }
        out.push(best / 420);
      }
      return out;
    }, { list: frames.map((f) => f.data), W, H });
    await reader.close();
    const samples = frames.map((f, i) => ({ ms: f.t - r.origin, f: fractions[i] })).filter((s) => s.ms >= 0 && s.ms <= flyable);
    if (flags.frames) frames.forEach((f) => { const ms = Math.round(f.t - r.origin); if (ms >= 0 && ms <= flyable + 800) writeFileSync(join(flags.frames, `run${run + 1}-${String(ms).padStart(6, '0')}.jpg`), Buffer.from(f.data, 'base64')); });
    let back = 0, backAt = 0, still = 0, stillAt = 0, last = samples[0];
    for (const s of samples) {
      if (s.f < last.f - 0.006 && last.f - s.f > back) { back = last.f - s.f; backAt = s.ms; }
      if (s.f > last.f + 0.002) last = s;
      else if (s.ms - last.ms > still) { still = s.ms - last.ms; stillAt = last.ms; }
    }
    const blocked = r.phases[0].at - (samples.find((s) => s.f > 0)?.ms ?? 0);
    const kind = r.estimate?.kind ?? '?';
    const est = r.estimate?.expectedMs ?? NaN;
    console.log(`run ${run + 1} (${kind}): promised ${(est / 1000).toFixed(1)} s, took ${(flyable / 1000).toFixed(1)} s (${est > flyable ? '+' : ''}${(((est - flyable) / flyable) * 100).toFixed(0)}%)  frames ${samples.length}  first bar at ${(samples.find((s) => s.f > 0)?.ms ?? NaN).toFixed(0)} ms  before the Simulator's phases ${(blocked / 1000).toFixed(1)} s  longest standstill ${(still / 1000).toFixed(1)} s at ${(stillAt / 1000).toFixed(1)} s  went back ${(back * 100).toFixed(1)}%${back > 0 ? ` at ${(backAt / 1000).toFixed(1)} s` : ''}`);
    const line = [];
    for (let s = 0; s * 1000 <= flyable; s++) { const at = samples.filter((x) => x.ms <= s * 1000).at(-1); line.push(at ? Math.round(at.f * 100) : '-'); }
    console.log(`  bar % by second: ${line.join(' ')}`);
    if (back > 0.006 || still > 3000) failed = true;
    void wall0;
    await ctx.close();
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
  await (server.close?.() ?? server.httpServer?.close());
}
process.exit(failed ? 1 : 0);
