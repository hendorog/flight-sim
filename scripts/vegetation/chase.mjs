#!/usr/bin/env node
// Stills from the real chase camera in several situations.  node scripts/vegetation/chase.mjs <outPrefix> [name,...]
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const [outPrefix = 'work/look/a', only] = process.argv.slice(2);
mkdirSync(dirname(resolve(outPrefix)), { recursive: true });
const VIEWS = {
  downwind: ['scenario=downwind&tod=11', 0.35],
  final: ['scenario=final&tod=16', 0.2],
  evening: ['scenario=downwind&tod=18.2', 0.3],
  ground: ['scenario=runway&tod=11', 0.1],
  cloud: ['scenario=cruise&tod=10&cover=0.4', 0.2],
};
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const port = await freePort();
const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null, fs: { strict: false } }, optimizeDeps: { holdUntilCrawlEnd: true } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl'] });
try {
  await Promise.all((only ? only.split(',') : Object.keys(VIEWS)).map(async (name) => {
    const [q, el] = VIEWS[name];
    const p = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
    p.on('pageerror', (e) => console.log(`[pageerror] ${name} ${e.message}`));
    await p.goto(`http://127.0.0.1:${port}/index.html?aircraft=c172s&ui=0&hud=0&mute=1&quality=high&ap=1&cam=chase&${q}`, { waitUntil: 'load' });
    await p.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
    await p.mouse.move(800, 450); await p.mouse.down(); await p.mouse.move(800, 450 + el / 0.005, { steps: 5 }); await p.mouse.up();
    await p.waitForTimeout(5000);
    writeFileSync(`${outPrefix}-${name}.png`, await p.screenshot());
    console.log(name, await p.evaluate(() => { const s = window.__sim, c = s.ctx.camera; const d = c.getWorldDirection(c.position.clone()); return JSON.stringify({ from: [-c.position.z, c.position.x, c.position.y].map(Math.round), hdg: Math.round(Math.atan2(d.x, -d.z) * 57.3), camY: Math.round(c.position.y), agl: Math.round(s.ctx.state.altAgl ?? s.ctx.state.agl ?? NaN), pitch: Math.round(Math.asin(d.y) * 57.3), stats: s.systems.terrain.vegetation.stats }); }));
  }));
} finally { await browser.close(); await server.close(); }
