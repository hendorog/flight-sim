#!/usr/bin/env node
// Film the real chase camera, looking down on the aircraft, in flight on autopilot.
//   node scripts/vegetation/chase-film.mjs <out.mp4> '<query>' [seconds] [elevation, rad]     env: WAIT (ms flown first)
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const [out, query, seconds = '12', el = '0.35'] = process.argv.slice(2);
const dir = `${resolve(out)}.frames`;
mkdirSync(dir, { recursive: true });
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const port = await freePort();
const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null }, optimizeDeps: { holdUntilCrawlEnd: true } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl'] });
try {
  const p = await (await browser.newContext({ viewport: { width: 960, height: 720 } })).newPage();
  p.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));
  await p.goto(`http://127.0.0.1:${port}/index.html?aircraft=c172s&ui=0&hud=0&mute=1&quality=high&ap=1&cam=chase&${query}`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
  await p.mouse.move(480, 200); await p.mouse.down(); await p.mouse.move(480, 200 + el / 0.005, { steps: 5 }); await p.mouse.up();
  await p.waitForTimeout(+(process.env.WAIT ?? 3000));
  const r = await p.evaluate(async (secs) => {
    const sim = window.__sim, post = sim.post, c = sim.ctx.renderer.domElement, orig = post.render, blobs = [], t = [];
    const agl0 = sim.summary().altitudeAGL;
    await new Promise((res) => {
      post.render = function (...a) {
        const x = orig.apply(this, a), now = sim.ctx.simTime;
        if (t.length && now === t[t.length - 1]) return x;
        t.push(now); blobs.push(c.toDataURL('image/jpeg', 0.92));
        if (now - t[0] >= secs) { post.render = orig; res(); }
        return x;
      };
    });
    return { blobs, t, agl: [agl0, sim.summary().altitudeAGL] };
  }, +seconds);
  let list = '';
  r.blobs.forEach((u, i) => { const f = `${String(i).padStart(4, '0')}.jpg`; writeFileSync(`${dir}/${f}`, Buffer.from(u.split(',')[1], 'base64')); list += `file '${f}'\nduration ${((r.t[i + 1] ?? r.t[i] + 0.03) - r.t[i]).toFixed(4)}\n`; });
  writeFileSync(`${dir}/list.txt`, list);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-i', `${dir}/list.txt`, '-vf', 'fps=60', '-pix_fmt', 'yuv420p', '-crf', '16', resolve(out)]);
  rmSync(dir, { recursive: true });
  console.log(`${out}: ${r.t.length} frames, AGL ${r.agl.map(Math.round).join(' -> ')} m`);
} finally { await browser.close(); await server.close(); }
