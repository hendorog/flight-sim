// Page side of stability.mjs: flies the camera along a straight path at a fixed step, warps each earlier frame
// into the current one through the depth buffer, and reports what changed beyond the camera's own motion.

import * as THREE from 'three';
import { FullscreenPass, passMaterial } from '../../src/render/post/FullscreenPass';
import { DEPTH_GLSL } from '../../src/core/shaderLib';

interface Frame { lum: Float32Array; blur: Float32Array; z: Float32Array; pos: THREE.Vector3; rot: THREE.Matrix3; png?: string }
interface Cfg { from: number[]; hdg: number; pitch: number; speed: number; frames: number; warm: number; gap: number; png: boolean; bands: number[]; still?: boolean }

const zMat = passMaterial({
  fragmentShader: `${DEPTH_GLSL}\nuniform sampler2D tDepth; varying vec2 vUv; void main() { float d = texture2D(tDepth, vUv).r; gl_FragColor = vec4(isSky(d) ? 0.0 : viewZFromDepth(d)); }`,
  uniforms: { tDepth: { value: null } },
});
const pass = new FullscreenPass();
let zRT: THREE.WebGLRenderTarget | null = null;

export function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(src.length), o = new Float32Array(src.length), n = 2 * r + 1;
  for (let y = 0; y < h; y++) { let s = r * src[y * w]; for (let x = -r; x < w; x++) { s += src[y * w + Math.min(w - 1, x + r)]; if (x >= 1) s -= src[y * w + Math.max(0, x - r - 1)]; if (x >= 0) t[y * w + x] = s / n; } }
  for (let x = 0; x < w; x++) { let s = r * t[x]; for (let y = -r; y < h; y++) { s += t[Math.min(h - 1, y + r) * w + x]; if (y >= 1) s -= t[Math.max(0, y - r - 1) * w + x]; if (y >= 0) o[y * w + x] = s / n; } }
  return o;
}

/** Hold the pose until the terrain tiles and tree cells in range are all in (a teleport's streaming is not flight). */
async function settle(sim: any, limitMs = 12000): Promise<void> {
  const t0 = performance.now(), terrain = sim.systems.terrain;
  let quiet = 0;
  while (quiet < 20 && performance.now() - t0 < limitMs) {
    await new Promise((r) => requestAnimationFrame(r));
    quiet = terrain.stats.inflight === 0 && terrain.vegetation.missingCells === 0 ? quiet + 1 : 0;
  }
  if (quiet < 20) console.error('stability: streaming did not settle');
}

export async function run(cfg: Cfg): Promise<{ g1: number[]; gN: number[]; share: number[]; png: string[]; heat: string | null; ms: number; still?: { blur: number[]; z: number[] } }> {
  const sim = (window as any).__sim, post = sim.post, r: THREE.WebGLRenderer = sim.ctx.renderer, gl = r.getContext() as WebGL2RenderingContext;
  const cam: THREE.PerspectiveCamera = sim.ctx.camera;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  if (!zRT || zRT.width !== w || zRT.height !== h) zRT = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: false });
  const [n0, e0, u0] = cfg.from, hd = (cfg.hdg * Math.PI) / 180, pt = (cfg.pitch * Math.PI) / 180;
  const step = cfg.still ? 0 : cfg.speed / 60;
  const place = (k: number): void => {
    const n = n0 + Math.cos(hd) * step * k, e = e0 + Math.sin(hd) * step * k;
    sim.sim.setFixedCamera([n, e, u0], [n + Math.cos(hd) * 100, e + Math.sin(hd) * 100, u0 + Math.tan(pt) * 100]);
  };
  const orig = post.render;
  const frames: Frame[] = [], pngs: string[] = [];
  const grab = (): Frame => {
    const px = new Uint8Array(w * h * 4);
    r.setRenderTarget(null);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const lum = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) lum[i] = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
    zMat.uniforms.tDepth.value = post.hdr.depthTexture;
    pass.render(r, zMat, zRT);
    const zz = new Float32Array(w * h * 4);
    r.readRenderTargetPixels(zRT!, 0, 0, w, h, zz);
    const z = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) z[i] = zz[i * 4];
    r.setRenderTarget(null);
    cam.updateMatrixWorld();
    const q = new THREE.Quaternion(), p = new THREE.Vector3();
    cam.matrixWorld.decompose(p, q, new THREE.Vector3());
    return { lum, blur: boxBlur(lum, w, h, 3), z, pos: p, rot: new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(q)), png: cfg.png ? r.domElement.toDataURL('image/png') : undefined };
  };
  let k = -cfg.warm;
  place(k);
  await settle(sim);
  const t0 = performance.now();
  await new Promise<void>((res) => {
    post.render = function (...a: unknown[]) {
      const out = orig.apply(this, a);
      // The eye's adaptation runs on wall-clock time: start it settled, so no drift counts as change.
      if (k === -45) post.snapExposure();
      if (cfg.still && k === 0) { frames.push(grab()); pngs.push(frames[0].png!); post.render = orig; res(); return out; }
      if (k >= 0) { frames.push(grab()); if (cfg.png) pngs.push(frames[frames.length - 1].png!); }
      if (++k > cfg.frames) { post.render = orig; res(); return out; }
      place(k);
      return out;
    };
  });
  const ms = performance.now() - t0;
  if (cfg.still) return { g1: [], gN: [], share: [], png: pngs, heat: null, ms, still: { blur: Array.from(frames[0].blur, (x) => Math.round(x * 100) / 100), z: Array.from(frames[0].z, (x) => Math.round(x)) } };
  const tanY = Math.tan((cam.fov * Math.PI) / 360), tanX = tanY * cam.aspect;
  const heat = new Float32Array(w * h);
  // Mean absolute change of `field` between frame b and frame a warped into it, by distance band (surfaces seen in both).
  const compare = (field: 'lum' | 'blur', gap: number, keep: boolean): [number[], number[]] => {
    const sum = cfg.bands.map(() => 0), cnt = cfg.bands.map(() => 0);
    for (let f = gap; f < frames.length; f += gap === 1 ? 1 : 4) {
      const B = frames[f], A = frames[f - gap];
      const inv = A.rot.clone().transpose().multiply(B.rot).elements; // B view -> A view
      const dt = B.pos.clone().sub(A.pos).applyMatrix3(A.rot.clone().transpose());
      const src = A[field], dst = B[field];
      for (let y = 4; y < h - 4; y += 1) for (let x = 4; x < w - 4; x += 1) {
        const i = y * w + x, z = B.z[i];
        if (z <= 0) continue;
        const vx = ((x + 0.5) / w * 2 - 1) * tanX * z, vy = ((y + 0.5) / h * 2 - 1) * tanY * z, vz = -z;
        const ax = inv[0] * vx + inv[3] * vy + inv[6] * vz + dt.x, ay = inv[1] * vx + inv[4] * vy + inv[7] * vz + dt.y, az = -(inv[2] * vx + inv[5] * vy + inv[8] * vz + dt.z);
        if (az <= 0.5) continue;
        const sx = (ax / az / tanX * 0.5 + 0.5) * w - 0.5, sy = (ay / az / tanY * 0.5 + 0.5) * h - 0.5;
        const ix = Math.floor(sx), iy = Math.floor(sy);
        if (ix < 4 || iy < 4 || ix >= w - 5 || iy >= h - 5) continue;
        const j = iy * w + ix;
        // Occlusion: another surface there before (nearer by more than 4 %, or 6 m).
        const za = A.z[(sy - iy > 0.5 ? j + w : j) + (sx - ix > 0.5 ? 1 : 0)];
        if (Math.abs(za - az) > Math.max(6, 0.04 * az)) continue;
        const fx = sx - ix, fy = sy - iy;
        const v = (src[j] * (1 - fx) + src[j + 1] * fx) * (1 - fy) + (src[j + w] * (1 - fx) + src[j + w + 1] * fx) * fy;
        const e = Math.abs(dst[i] - v), dist = Math.hypot(vx, vy, vz);
        let b = 0; while (b < cfg.bands.length - 1 && dist > cfg.bands[b]) b++;
        sum[b] += e; cnt[b]++;
        if (keep) heat[i] = Math.max(heat[i], e);
      }
    }
    const total = cnt.reduce((a, b) => a + b, 0);
    return [[...sum.map((s, i) => s / Math.max(1, cnt[i])), sum.reduce((a, b) => a + b, 0) / Math.max(1, total)], cnt.map((c) => c / Math.max(1, total))];
  };
  const [g1, share] = compare('lum', 1, false);
  const [gN] = compare('blur', cfg.gap, true);
  let heatPng: string | null = null;
  if (cfg.png) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const c2 = c.getContext('2d')!, img = c2.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = Math.min(255, heat[(h - 1 - y) * w + x] * 5), o = (y * w + x) * 4; img.data[o] = v; img.data[o + 1] = v * 0.6; img.data[o + 2] = 40; img.data[o + 3] = 255; }
    c2.putImageData(img, 0, 0);
    heatPng = c.toDataURL('image/png');
  }
  return { g1, gN, share, png: pngs, heat: heatPng, ms };
}

/**
 * Filmstrip: `points` screen positions (0..1, of the last frame) followed in the world through the flight, one row
 * each, one column every `every` frames, each crop `size` px of the frame enlarged `zoom` times.
 */
export async function strip(cfg: Cfg & { every: number; points: number[][]; trees?: number; size: number; zoom: number }): Promise<{ png: string; counts: number[][]; dist: number[][] }> {
  const sim = (window as any).__sim, post = sim.post, r: THREE.WebGLRenderer = sim.ctx.renderer, cam: THREE.PerspectiveCamera = sim.ctx.camera, v = sim.systems.terrain.vegetation;
  const gl = r.getContext() as WebGL2RenderingContext, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  if (!zRT || zRT.width !== w || zRT.height !== h) zRT = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: false });
  const [n0, e0, u0] = cfg.from, hd = (cfg.hdg * Math.PI) / 180, pt = (cfg.pitch * Math.PI) / 180, step = cfg.speed / 60;
  const place = (k: number): void => { const n = n0 + Math.cos(hd) * step * k, e = e0 + Math.sin(hd) * step * k; sim.sim.setFixedCamera([n, e, u0], [n + Math.cos(hd) * 100, e + Math.sin(hd) * 100, u0 + Math.tan(pt) * 100]); };
  const orig = post.render, shots: { c: HTMLCanvasElement; vp: THREE.Matrix4 }[] = [], counts: number[][] = [];
  let pts: THREE.Vector3[] = [], k = -cfg.warm;
  place(k);
  await settle(sim);
  await new Promise<void>((res) => {
    post.render = function (...a: unknown[]) {
      const out = orig.apply(this, a);
      if (k === -45) post.snapExposure();
      if (k >= 0 && k % cfg.every === 0) {
        const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d')!.drawImage(r.domElement, 0, 0);
        cam.updateMatrixWorld();
        shots.push({ c, vp: new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse) });
        counts.push([k, v.stats.impostors, v.stats.near, v.uniforms.uFrame.value, post.taa.material.uniforms.uAlpha.value]);
        if (k >= cfg.frames) {
          zMat.uniforms.tDepth.value = post.hdr.depthTexture; pass.render(r, zMat, zRT);
          const tanY = Math.tan((cam.fov * Math.PI) / 360), px = new Float32Array(4);
          pts = cfg.points.map(([x, y]) => { r.readRenderTargetPixels(zRT!, Math.round(x * w), Math.round((1 - y) * h), 1, 1, px); const z = px[0]; return new THREE.Vector3((x * 2 - 1) * tanY * cam.aspect * z, (1 - 2 * y) * tanY * z, -z).applyMatrix4(cam.matrixWorld); });
          r.setRenderTarget(null); post.render = orig; res(); return out;
        }
      }
      k++; place(k);
      return out;
    };
  });
  // The open-country trees that fade in last (highest ranks) and stay in the picture throughout.
  if (cfg.trees) {
    const cand: { p: THREE.Vector3; r: number }[] = [];
    const inView = (p: THREE.Vector3): boolean => shots.every((f) => { const q = p.clone().applyMatrix4(f.vp); return q.z < 1 && Math.abs(q.x) < 0.88 && Math.abs(q.y) < 0.85; });
    for (const c of v.cells.values()) {
      if (!c.data) continue;
      const a = c.data.instances;
      for (let i = 0; i < c.data.openCount; i++) {
        const q = new THREE.Vector3(a[i * 6], a[i * 6 + 1], -a[i * 6 + 2]);
        if (q.distanceTo(cam.position) < 650 && a[i * 6 + 3] > 7 && inView(q)) cand.push({ p: q, r: a[i * 6 + 5] % 1 });
      }
    }
    cand.sort((x, y) => y.r - x.r);
    pts = [];
    for (const c of cand) if (pts.length < cfg.trees && pts.every((p) => p.distanceTo(c.p) > 40)) pts.push(c.p);
  }
  const s = cfg.size * cfg.zoom, c = document.createElement('canvas'); c.width = s * shots.length; c.height = s * pts.length;
  const c2 = c.getContext('2d')!; c2.imageSmoothingEnabled = false;
  pts.forEach((p, j) => shots.forEach((f, i) => { const q = p.clone().applyMatrix4(f.vp); const x = (q.x * 0.5 + 0.5) * w - cfg.size / 2, y = (0.5 - q.y * 0.5) * h - cfg.size / 2; c2.drawImage(f.c, Math.round(x), Math.round(y), cfg.size, cfg.size, i * s, j * s, s - 2, s - 2); }));
  // Each point's depth in each shot, m.
  const dist = pts.map((p) => shots.map((f) => Math.round(new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(f.vp).w)));
  return { png: c.toDataURL('image/png'), counts, dist };
}

/** Per-frame state around a sudden change: mean luminance and dark-pixel share of the frame, tiles drawn, cascades. */
export async function trace(cfg: Cfg): Promise<{ rows: string[]; pngs: string[] }> {
  const sim = (window as any).__sim, post = sim.post, r: THREE.WebGLRenderer = sim.ctx.renderer, terrain = sim.systems.terrain, sky = sim.systems.sky, v = terrain.vegetation;
  const gl = r.getContext() as WebGL2RenderingContext, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const [n0, e0, u0] = cfg.from, hd = (cfg.hdg * Math.PI) / 180, pt = (cfg.pitch * Math.PI) / 180, step = cfg.speed / 60;
  const place = (k: number): void => { const n = n0 + Math.cos(hd) * step * k, e = e0 + Math.sin(hd) * step * k; sim.sim.setFixedCamera([n, e, u0], [n + Math.cos(hd) * 100, e + Math.sin(hd) * 100, u0 + Math.tan(pt) * 100]); };
  const orig = post.render, rows: string[] = [], pngs: string[] = [];
  let k = -cfg.warm, last = -1, lastPng = '', lastTiles = '';
  place(k);
  await settle(sim);
  await new Promise<void>((res) => {
    post.render = function (...a: unknown[]) {
      const out = orig.apply(this, a);
      if (k === -45) post.snapExposure();
      if (k >= 0) {
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let dark = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i + 1] < 52) dark++;
        const share = (1000 * dark) / (w * h);
        const byLevel: Record<string, number> = {};
        let ids = 0;
        sim.ctx.scene.traverseVisible((o: THREE.Object3D) => { const m = o as THREE.Mesh; if (m.isMesh && /tile|terrain/i.test(m.name || m.parent?.name || '')) { const key = m.name || 'tile'; byLevel[key] = (byLevel[key] ?? 0) + 1; ids = (ids * 31 + m.id) | 0; } });
        const tiles = `${ids}`, png = r.domElement.toDataURL('image/png');
        const c = sky.shadows.lights[2];
        rows.push(`${k} dark ${share.toFixed(1)} tiles#${tiles}${tiles !== lastTiles ? '*' : ' '} inflight ${terrain.stats.inflight} missing ${Math.round(terrain.stats.nearestMissing)} imp ${v.stats.impostors} live ${v.farLive} c2 pos ${c.target.position.toArray().map((x: number) => x.toFixed(1))} nb ${c.shadow.normalBias.toFixed(2)} far ${c.shadow.camera.far.toFixed(0)}`);
        if (last >= 0 && Math.abs(share - last) > 0.25 * Math.max(last, share, 2) && pngs.length < 6) pngs.push(lastPng, png);
        last = share; lastPng = png; lastTiles = tiles;
      }
      if (++k > cfg.frames) { post.render = orig; res(); return out; }
      place(k);
      return out;
    };
  });
  return { rows, pngs };
}

/** Time per frame at the start pose, ms: the scene drawn 40 times back to back and drained, three times over. */
export async function cost(cfg: Cfg): Promise<{ ms: number[] }> {
  const sim = (window as any).__sim, post = sim.post, r: THREE.WebGLRenderer = sim.ctx.renderer, gl = r.getContext() as WebGL2RenderingContext;
  const [n, e, u] = cfg.from, hd = (cfg.hdg * Math.PI) / 180, pt = (cfg.pitch * Math.PI) / 180;
  sim.sim.setFixedCamera([n, e, u], [n + Math.cos(hd) * 100, e + Math.sin(hd) * 100, u + Math.tan(pt) * 100]);
  await settle(sim);
  const px = new Uint8Array(4), orig = post.render, ms: number[] = [];
  const drain = (): void => { r.setRenderTarget(null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); };
  for (let k = 0; k < 3; k++) {
    await new Promise<void>((res) => {
      post.render = function (...a: unknown[]) {
        drain();
        const t0 = performance.now();
        for (let i = 0; i < 40; i++) { sim.systems.sky.shadows.lights.forEach((l: THREE.DirectionalLight, j: number) => { if (i % sim.systems.sky.shadows.config.updatePeriod[j] === 0) l.shadow.needsUpdate = true; }); orig.apply(this, a); }
        drain();
        ms.push((performance.now() - t0) / 40);
        post.render = orig;
        res();
      };
    });
  }
  return { ms };
}
