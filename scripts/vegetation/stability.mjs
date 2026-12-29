#!/usr/bin/env node
// How stable the picture is as the viewer flies over trees.  node scripts/vegetation/stability.mjs <outPrefix> [variant,...]
// Flies a chase-height camera over forest and over farmland at a fixed step. For every pixel seen in both frames it
// compares the frame with an earlier one warped through the depth buffer (0-255 luminance, by distance band):
//   shimmer  change over one frame, full resolution (sparkle, crawl)
//   (STRIP=1: filmstrips of single trees; STILL=1: the variants at rest against the first)
//   morph    change over GAP frames after a 7x7 blur (trees, crowns or ground changing their look)
// env: AGL (m), SPEED (m/s), PITCH (deg), FRAMES, GAP, W, H, Q, VIEWS (forest,open), HDG, EXTRA (query), PNG=1
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const [outPrefix = 'work/stab', only = 'base'] = process.argv.slice(2);
const E = process.env;
const W = +(E.W ?? 1280), H = +(E.H ?? 720);
mkdirSync(dirname(resolve(outPrefix)), { recursive: true });

// (Join variants with +, e.g. impostors+noshell.)
// Each variant runs in the page before the flight; its return value undoes it.
const VARIANTS = {
  base: '() => {}',
  notaa: '() => { post.temporalAA = false; return () => { post.temporalAA = true; }; }',
  // The temporal pass without its history sharpening.
  soft: '() => { const o = post.taa.sharpen; post.taa.sharpen = 0; return () => { post.taa.sharpen = o; }; }',
  nocast: '() => { const m = []; v.root.traverse((o) => { if (/impostors/.test(o.name)) m.push(o); }); m.forEach((o) => { o.castShadow = false; }); return () => m.forEach((o) => { o.castShadow = true; }); }',
  norecv: '() => { const m = []; v.root.traverse((o) => { if (/impostors/.test(o.name)) m.push(o); }); m.forEach((o) => { o.receiveShadow = false; }); return () => m.forEach((o) => { o.receiveShadow = true; }); }',
  noimp: '() => { const m = []; v.root.traverse((o) => { if (/impostors/.test(o.name)) m.push(o); }); m.forEach((o) => { o.visible = false; }); return () => m.forEach((o) => { o.visible = true; }); }',
  shellfar: '() => { const a = v.applyRanges.bind(v); v.applyRanges = () => { a(); v.forestFade.set(v.preset.dense * 0.63, v.preset.dense * 1.6); }; v.applyRanges(); return () => { delete v.applyRanges; v.applyRanges(); }; }',
  notrees: '() => { v.root.visible = false; return () => { v.root.visible = true; }; }',
  // Hand-over and shell distances held about the far field: what they do as they sweep over the ground.
  meshes: '() => { const p = v.preset; v.preset = { ...p, near: 400, nearOpen: 400 }; v.applyRanges(); v.lastNear.set(Infinity, 0, 0); return () => { v.preset = p; v.applyRanges(); v.lastNear.set(Infinity, 0, 0); }; }',
  impostors: '() => { const p = v.preset; v.preset = { ...p, near: 0, nearOpen: 0 }; v.applyRanges(); v.lastNear.set(Infinity, 0, 0); return () => { v.preset = p; v.applyRanges(); v.lastNear.set(Infinity, 0, 0); }; }',
  // No thinning: every impostor drawn as far as the forest reaches (budget raised to match).
  nothin: '() => { const p = v.preset; v.preset = { ...p, dense: 3000, forestFar: 3600, impostorBudget: 500000 }; v.far.forEach((l) => l.reserve(550000)); v.applyRanges(); v.lastFar.set(Infinity, 0, 0); return () => { v.preset = p; v.applyRanges(); v.lastFar.set(Infinity, 0, 0); }; }',
  // The canopy shell never rises (bare forest floor under the trees at every distance).
  noshell: '() => { const a = v.applyRanges.bind(v); v.applyRanges = () => { a(); v.forestFade.set(1e6, 2e6); }; v.applyRanges(); return () => { delete v.applyRanges; v.applyRanges(); }; }',
// The sun's cascades: none casting; the 300 m split moved out to 700 m.
  noshadow: '() => { const L = sky.shadows.lights, k = sky.shadows.update.bind(sky.shadows); sky.shadows.update = (c, d, col) => k(c, d, col, 0); return () => { delete sky.shadows.update; }; }',
  // Reference shadows: one 8192 map over everything in the middle distance.
  sharp: '() => { const S = sky.shadows, o = S.config, u = v.uniforms.uShadowMapSize; S.config = { ...o, splits: [6, 40, 700, 2500, 12000], ground: undefined }; const L = S.lights[2]; L.shadow.mapSize.set(8192, 8192); L.shadow.map?.dispose(); L.shadow.map = null; return () => { S.config = o; L.shadow.mapSize.set(o.mapSize, o.mapSize); L.shadow.map?.dispose(); L.shadow.map = null; }; }',
  // The ground cascade at its fixed reach.
  fixedreach: '() => { const S = sky.shadows, o = S.config; S.config = { ...o, ground: undefined }; return () => { S.config = o; }; }',
  split700: '() => { const c = sky.shadows.config, o = c.splits; c.splits = [6, 40, 700, 2500, 12000]; return () => { c.splits = o; }; }',
};
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const port = await freePort();
const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null, fs: { strict: false } }, optimizeDeps: { holdUntilCrawlEnd: true } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl', '--disable-gpu-vsync', '--disable-frame-rate-limit'] });
try {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 1500)); });
  await p.goto(`http://127.0.0.1:${port}/index.html?aircraft=c172s&scenario=downwind&ui=0&hud=0&cover=0&cirrus=0&mute=1&freeze=1&clock=0&tod=11&quality=${E.Q ?? 'high'}&camPos=1100,-800,600&camLook=1100,-1500,200${E.EXTRA ?? ''}`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 180000 });
  await p.waitForTimeout(3000);
  // The sliding-window blur against a direct one (a wrong blur once put stripes in every morph figure).
  const blurErr = await p.evaluate(async () => {
    const { boxBlur } = await import('/scripts/vegetation/stabilityPage.ts');
    const w = 23, h = 17, r = 3, a = Float32Array.from({ length: w * h }, () => Math.random() * 255), b = boxBlur(a, w, h, r);
    let e = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) s += a[Math.min(h - 1, Math.max(0, y + j)) * w + Math.min(w - 1, Math.max(0, x + i))]; e = Math.max(e, Math.abs(b[y * w + x] - s / 49)); }
    return e;
  });
  if (blurErr > 0.01) throw new Error(`box blur is wrong by ${blurErr}`);
  const bands = (E.BANDS ?? '80,130,200,400,1000,99999').split(',').map(Number);
  // Where to fly: over the densest forest cell in range, and over the cell with most open trees.
  const spots = await p.evaluate(() => {
    const v = window.__sim.systems.terrain.vegetation, all = [...v.cells.values()].filter((c) => c.data && c.data.count > 0);
    const mid = (c) => { const a = c.data.instances; let y = 0; for (let i = 0; i < c.data.count; i++) y = Math.max(y, a[i * 6 + 1]); return [(c.cz + 0.5) * 256, (c.cx + 0.5) * 256, y]; };
    const pick = (f) => all.reduce((b, c) => (f(c) > f(b) ? c : b));
    // The wood the final approach crosses, from the aircraft's own start (EXTRA=&scenario=final).
    const c0 = window.__sim.ctx.camera.position;
    return { here: [-c0.z, c0.x, c0.y - 0], forest: mid(pick((c) => c.data.count - c.data.openCount * 2)), open: mid(pick((c) => (c.data.count < 500 ? c.data.openCount : 0))) };
  });
  console.log(JSON.stringify(spots));
  console.log(`columns: distance <= ${bands.join(', ')} m, then all`);
  const stills = {};
  // How many impostors the plan would want with no capacity limit, against what the list holds.
  const demand = () => p.evaluate(() => { const v = window.__sim.systems.terrain.vegetation, c = window.__sim.ctx.camera.position, P = v.preset; let want = 0; for (const x of v.cells.values()) { if (!x.data) continue; const e0 = x.cx * 256, n0 = x.cz * 256, de = Math.max(e0 - c.x, 0, c.x - e0 - 256), dn = Math.max(n0 + c.z, 0, -c.z - n0 - 256), d = Math.max(1, Math.hypot(de, dn) - 150); if (d > P.far) continue; const keep = (P.dense / d) ** 1.5, a = x.data.instances; for (let i = 0; i < x.data.count; i++) { const vv = a[i * 6 + 5]; if ((vv - Math.floor(vv)) / 0.99 < keep && (i < x.data.openCount || d <= P.forestFar)) want++; } } return { want, capacity: v.far[0].array.length / 6, held: v.stats.impostors }; });
  for (const view of (E.VIEWS ?? 'forest,open').split(',')) {
    const [n, e, y] = spots[view], hdg = +(E.HDG ?? 0), speed = +(E.SPEED ?? 50), frames = +(E.FRAMES ?? 48);
    const back = 260, h = hdg * Math.PI / 180;
    const cfg = { from: E.FROM ? E.FROM.split(',').map(Number) : [n - Math.cos(h) * back, e - Math.sin(h) * back, y + +(E.AGL ?? 75)], hdg, pitch: +(E.PITCH ?? -20), speed, frames, warm: 90, gap: +(E.GAP ?? 24), png: E.PNG === '1' || E.STILL === '1', bands, still: E.STILL === '1' };
    // COST=1: drained CPU+GPU time per frame at the start pose (run nothing else beside it).
    if (E.COST === '1') Object.assign(cfg, { cost: true });
    // TRACE=1: per-frame state, and the frames either side of any sudden change in the share of dark pixels.
    if (E.TRACE === '1') Object.assign(cfg, { trace: true });
    // TREES=n: follow the n open-country trees that fade in last instead of screen points.
    // STRIP=1: filmstrips of single trees followed through STRIP_FRAMES of flight (stabilityPage.ts strip).
    if (E.STRIP === '1') Object.assign(cfg, { strip: true, frames: +(E.FRAMES ?? 160), every: +(E.EVERY ?? 20), size: +(E.SIZE ?? 96), zoom: 2, trees: +(E.TREES ?? 0), points: JSON.parse(E.POINTS ?? '[[0.35,0.55],[0.6,0.6],[0.5,0.75],[0.7,0.85]]') });
    for (const name of only.split(',')) {
      const r = await p.evaluate(async ([src, cfg]) => {
        const sim = window.__sim, post = sim.post, v = sim.systems.terrain.vegetation, sky = sim.systems.sky;
        const m = await import('/scripts/vegetation/stabilityPage.ts');
        const undos = src.map((f) => eval(`(${f})`)());
        const undo = () => undos.reverse().forEach((u) => u?.());
        const out = cfg.cost ? await m.cost(cfg) : cfg.trace ? await m.trace(cfg) : cfg.strip ? await m.strip(cfg) : await m.run(cfg);
        undo?.();
        return out;
      }, [name.split('+').map((n) => VARIANTS[n]), cfg]);
      if (name === 'base') console.log('impostor list', JSON.stringify(await demand()));
      if (cfg.cost) { console.log(`cost ${view.padEnd(7)}${name.padEnd(20)} ${r.ms.map((x) => x.toFixed(2)).join('  ')} ms/frame`); continue; }
      if (cfg.trace) {
        console.log(view, name); r.rows.forEach((x) => console.log(x));
        r.pngs.forEach((u, i) => writeFileSync(`${outPrefix}-${view}-${name}-jump${i >> 1}${i & 1 ? 'b' : 'a'}.png`, Buffer.from(u.split(',')[1], 'base64')));
        continue;
      }
      if (cfg.strip) {
        console.log(view, name, 'frame,impostors,near:', r.counts.map((c) => c.join('/')).join(' '));
        console.log('depths', JSON.stringify(r.dist));
        writeFileSync(`${outPrefix}-${view}-${name}-strip.png`, Buffer.from(r.png.split(',')[1], 'base64'));
        continue;
      }
      if (cfg.still) {
        (stills[view] ??= {})[name] = r.still;
        writeFileSync(`${outPrefix}-${view}-${name}-still.png`, Buffer.from(r.png[0].split(',')[1], 'base64'));
        continue;
      }
      const f = (a) => a.map((x) => x.toFixed(2).padStart(6)).join('');
      console.log(`${view.padEnd(7)}${name.padEnd(11)} shimmer${f(r.g1)}   morph${f(r.gN)}   share${r.share.map((x) => (100 * x).toFixed(0).padStart(4)).join('')}`);
      r.png.forEach((u, i) => { if (i % 12 === 0) writeFileSync(`${outPrefix}-${view}-${name}-${String(i).padStart(2, '0')}.png`, Buffer.from(u.split(',')[1], 'base64')); });
      if (r.heat) writeFileSync(`${outPrefix}-${view}-${name}-heat.png`, Buffer.from(r.heat.split(',')[1], 'base64'));
    }
    // STILL=1: the same pose drawn each way, settled, against the first variant (blurred luminance).
    if (E.STILL === '1') {
      const [ref, ...rest] = only.split(',');
      const A = stills[view][ref];
      for (const name of rest) {
        const B = stills[view][name];
        const e = bands.map(() => [0, 0, 0]);
        for (let i = 0; i < A.blur.length; i++) { const z = A.z[i]; if (z <= 0) continue; let b = 0; while (b < bands.length - 1 && z > bands[b]) b++; const d = B.blur[i] - A.blur[i]; e[b][0] += Math.abs(d); e[b][1] += d; e[b][2]++; }
        const f = (k) => e.map((x) => (x[k] / Math.max(1, x[2])).toFixed(2).padStart(7)).join('');
        console.log(`still ${view.padEnd(7)}${name.padEnd(11)} vs ${ref}: |diff|${f(0)}   mean diff${f(1)}`);
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
