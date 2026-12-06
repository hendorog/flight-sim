#!/usr/bin/env node
// Usage: node scripts/replay-check.mjs [outDir]   (default shots/final/replay-check)
// The instant replay in the real app (cruise): fly 8 s, Shift+P, and check that the simulation is held, the drawn
// aircraft goes back along its track and comes forward again while the flight model's state does not move, the bar's
// keys work (Space, Left, the speed), no flight control changes, and Escape gives the present back exactly. Then a
// crash: the dialog's "Watch replay" plays and the dialog returns afterwards. Exits non-zero on a failed check or a
// page error.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import net from 'node:net';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const out = process.argv[2] ?? `${root}/shots/final/replay-check`;
mkdirSync(out, { recursive: true });
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const server = await (await createServer({ root, logLevel: 'error', server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null } })).listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
let failed = 0;
const check = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`); if (!ok) failed++; };
const look = () => {
  const sim = window.__sim, ph = sim.physics;
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  return { time: ph.time, live: { ...ph.fm.state.position }, drawn: { ...ph.renderState.position }, gap: d(ph.fm.state.position, ph.renderState.position), replay: sim.replay.state, recorded: sim.replay.recorded,
    controls: JSON.stringify({ t: sim.ctx.controls.throttle, f: sim.ctx.controls.flaps, e: sim.ctx.controls.elevator }), camera: sim.ctx.cameraMode, paused: sim.ctx.paused,
    bar: !document.querySelector('#fsui .replay-bar')?.classList.contains('hidden') && !!document.querySelector('#fsui .replay-bar'), dialog: [...document.querySelectorAll('#fsui .card')].some((c) => c.offsetParent && /Watch replay/.test(c.textContent)), crashed: ph.state.crashed };
};
try {
  const p = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  p.on('pageerror', (e) => errors.push(e.stack ?? e.message));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(`http://127.0.0.1:${port}/index.html?aircraft=c172s&scenario=cruise&hints=0&resume=0`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__ready === true && !!window.__sim, null, { timeout: 240000 });
  await sleep(8000);
  const before = await p.evaluate(look);
  check('recorded while flying', before.recorded > 5, `${before.recorded.toFixed(1)} s`);
  await p.keyboard.press('Shift+KeyP');
  await sleep(600);
  const r1 = await p.evaluate(look);
  await sleep(2000);
  const r2 = await p.evaluate(look);
  await p.screenshot({ path: `${out}/replay.png` });
  check('replay running, bar shown', !!r1.replay && r1.bar);
  check('simulation held', Math.abs(r2.time - r1.time) < 1e-9 && Math.hypot(r2.live.x - r1.live.x, r2.live.y - r1.live.y) < 1e-6, `dt ${(r2.time - r1.time).toFixed(4)}`);
  check('the drawn aircraft is back along its track', r1.gap > 50, `${r1.gap.toFixed(0)} m behind`);
  check('and comes forward as it plays', r2.gap < r1.gap - 30 && r2.replay.t > r1.replay.t + 1.5, `${r1.gap.toFixed(0)} -> ${r2.gap.toFixed(0)} m`);
  check('outside view for the replay', r1.camera !== 'cockpit', r1.camera);
  await p.keyboard.press('Space');
  await sleep(300);
  const p1 = await p.evaluate(look);
  await sleep(700);
  const p2 = await p.evaluate(look);
  check('Space pauses the replay', !p1.replay.playing && Math.abs(p2.replay.t - p1.replay.t) < 1e-9, JSON.stringify([p1.replay, p2.replay]));
  await p.keyboard.press('ArrowLeft');
  await p.keyboard.press('F6');
  await p.keyboard.press('F4');
  await p.keyboard.press('ArrowUp');
  await sleep(300);
  const p3 = await p.evaluate(look);
  check('Left scrubs back 2 s', Math.abs(p2.replay.t - p3.replay.t - 2) < 0.05 || Math.abs(p3.replay.t - p3.replay.start) < 0.05, `${(p2.replay.t - p3.replay.t).toFixed(2)} s`);
  check('flight keys change nothing during the replay', p3.controls === before.controls, `${before.controls} -> ${p3.controls}`);
  await p.keyboard.press('Comma');
  await p.keyboard.press('Space');
  await sleep(1000);
  const p4 = await p.evaluate(look);
  check('half speed', p4.replay.speed === 0.5 && Math.abs(p4.replay.t - p3.replay.t - 0.5) < 0.2, `${(p4.replay.t - p3.replay.t).toFixed(2)} s in 1 s`);
  await p.keyboard.press('Escape');
  await sleep(500);
  const after = await p.evaluate(look);
  check('Escape ends it: bar gone, cockpit view back, the present on screen', !after.replay && !after.bar && after.camera === before.camera && after.gap < 5, `gap ${after.gap.toFixed(2)} m, ${after.camera}`);
  check('the flight goes on from where it was held', after.time > r1.time && after.time < r1.time + 2 && !after.paused, `${(after.time - r1.time).toFixed(2)} s on`);
  // A crash: the dialog offers the replay and returns after it.
  await p.evaluate(() => {
    const ph = window.__sim.physics, s = ph.state;
    ph.fm.setKinematics({ position: { ...s.position, z: s.position.z + s.altitudeAGL - 40 }, orientation: s.orientation, velocity: { x: 50 * Math.cos(s.heading), y: 50 * Math.sin(s.heading), z: 30 }, angularVelocity: { x: 0, y: 0, z: 0 } });
  });
  await sleep(4000);
  const c1 = await p.evaluate(look);
  check('crashed, dialog with Watch replay', c1.crashed && c1.dialog);
  await p.keyboard.press('KeyP');
  await sleep(1500);
  const c2 = await p.evaluate(look);
  await p.screenshot({ path: `${out}/crash-replay.png` });
  check('the crash replay runs with the dialog away', !!c2.replay && c2.bar && !c2.dialog);
  await p.keyboard.press('Escape');
  await sleep(500);
  const c3 = await p.evaluate(look);
  check('the dialog returns after the replay', !c3.replay && c3.dialog);
  check('no page or console errors', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
