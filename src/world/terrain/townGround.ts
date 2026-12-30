// The ground of the valley town's blocks, painted once from its layout (airport/townPlan.ts) into a texture for the
// ground shader: lawns lot by lot, drives, footpaths along the streets, sealed yards behind the shops, playing fields.
// Mip levels blur it with distance. Present day only (the shader reads it in presentText).

import * as THREE from 'three';
import { carParkRows, currentTownPlan, driveOffset, type TownPlan } from '../airport/townPlan';
import { rng } from '../airport/noise';
import { seeded } from '../worldSeed';

/** Texels a side: about 1 m each over a town of 700 m radius. */
export const TOWN_MAP_SIZE = 1536;
/** The map's reach from the centre, m (the outermost blocks' far edges). */
const reachOf = (plan: TownPlan): number => plan.radius + 60;

type RGB = readonly [number, number, number];

// Linear albedo.
const LAWNS: readonly RGB[] = [[0.052, 0.083, 0.026], [0.064, 0.092, 0.03], [0.044, 0.07, 0.024], [0.082, 0.092, 0.038], [0.058, 0.078, 0.032]];
const GARDEN: RGB = [0.038, 0.034, 0.022];
const HEDGE: RGB = [0.022, 0.036, 0.014];
const VERGE: RGB = [0.06, 0.082, 0.032];
const PATH: RGB = [0.14, 0.135, 0.12];
const DRIVES: readonly RGB[] = [[0.17, 0.165, 0.15], [0.1, 0.1, 0.1], [0.15, 0.13, 0.1]];
const SEAL: RGB = [0.068, 0.067, 0.063];
const FIELD: readonly RGB[] = [[0.066, 0.105, 0.03], [0.055, 0.092, 0.027]];
const LINE: RGB = [0.45, 0.46, 0.43];

/** Paint the town's blocks: RGBA rows from the map's (-reach, -reach) corner, x fastest; sRGB with the cover as alpha. */
export function paintTown(plan: TownPlan, size = TOWN_MAP_SIZE): Uint8Array<ArrayBuffer> {
  const half = reachOf(plan), px = size / (2 * half);
  const data = new Uint8Array(size * size * 4);
  const enc = (v: number): number => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  // Lawn colour everywhere, so the filtered edge of a block takes no dark rim from the empty texels.
  const base = LAWNS[0].map(enc);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = base[0];
    data[i * 4 + 1] = base[1];
    data[i * 4 + 2] = base[2];
  }
  /** Whether the block at hand has ground that is no good for houses. */
  let clip = false;
  /** The pieces it is cut into there, m: small ones for a sealed yard's edge, which shows. */
  let tile = 9;
  /** Fill a rectangle (town coordinates), each edge texel by the share it covers. */
  const fill = (x0: number, x1: number, y0: number, y1: number, c: RGB, strength = 1): void => {
    // Cut up and drawn only where houses may stand: the town stops at the approach and at wet ground.
    if (clip && (Math.abs(x1 - x0) > 1.4 * tile || Math.abs(y1 - y0) > 1.4 * tile)) {
      const nx = Math.max(1, Math.round(Math.abs(x1 - x0) / tile)), ny = Math.max(1, Math.round(Math.abs(y1 - y0) / tile));
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) paint(x0 + ((x1 - x0) * i) / nx, x0 + ((x1 - x0) * (i + 1)) / nx, y0 + ((y1 - y0) * j) / ny, y0 + ((y1 - y0) * (j + 1)) / ny, c, strength);
      return;
    }
    paint(x0, x1, y0, y1, c, strength);
  };
  const paint = (x0: number, x1: number, y0: number, y1: number, c: RGB, strength: number): void => {
    if (clip && !plan.usable((x0 + x1) / 2, (y0 + y1) / 2)) return;
    const a0 = Math.max(0, (Math.min(x0, x1) + half) * px), a1 = Math.min(size, (Math.max(x0, x1) + half) * px);
    const b0 = Math.max(0, (Math.min(y0, y1) + half) * px), b1 = Math.min(size, (Math.max(y0, y1) + half) * px);
    const col = c.map(enc);
    for (let j = Math.floor(b0); j < b1; j++) {
      const cy = Math.min(j + 1, b1) - Math.max(j, b0);
      for (let i = Math.floor(a0); i < a1; i++) {
        const k = strength * cy * (Math.min(i + 1, a1) - Math.max(i, a0));
        const o = (j * size + i) * 4;
        for (let q = 0; q < 3; q++) data[o + q] += (col[q] - data[o + q]) * k;
        data[o + 3] = Math.max(data[o + 3], Math.round(255 * k));
      }
    }
  };
  const r = rng(seeded(8807));
  const any = (list: readonly RGB[]): RGB => list[Math.floor(r() * list.length)];
  for (const b of plan.blocks) {
    if (b.use === 0) continue;
    const { x0, x1, y0, y1 } = b;
    const bw = x1 - x0, bh = y1 - y0;
    let good = 0;
    for (let j = 0; j < 7; j++) for (let i = 0; i < 7; i++) if (plan.usable(x0 + (i / 6) * bw, y0 + (j / 6) * bh)) good++;
    if (b.use === 2 ? good < 49 : !plan.lots.some((l) => l.block === b)) continue;
    clip = good < 49;
    tile = b.shops ? 3 : 9;
    fill(x0, x1, y0, y1, VERGE);
    if (b.use === 2) {
      // Mown in broad passes, a pitch marked out on it.
      const along = bw >= bh;
      const n = 8;
      for (let i = 0; i < n; i++) {
        const t0 = 8 + ((along ? bw : bh) - 16) * (i / n), t1 = 8 + ((along ? bw : bh) - 16) * ((i + 1) / n);
        if (along) fill(x0 + t0, x0 + t1, y0 + 8, y1 - 8, FIELD[i % 2]);
        else fill(x0 + 8, x1 - 8, y0 + t0, y0 + t1, FIELD[i % 2]);
      }
      const m = 16, w = 0.5;
      for (const [a, c, d, e] of [[x0 + m, x1 - m, y0 + m, y0 + m + w], [x0 + m, x1 - m, y1 - m - w, y1 - m], [x0 + m, x0 + m + w, y0 + m, y1 - m], [x1 - m - w, x1 - m, y0 + m, y1 - m]]) fill(a, c, d, e, LINE);
      if (along) fill((x0 + x1 - w) / 2, (x0 + x1 + w) / 2, y0 + m, y1 - m, LINE);
      else fill(x0 + m, x1 - m, (y0 + y1 - w) / 2, (y0 + y1 + w) / 2, LINE);
    } else if (b.shops) {
      // Paved to the walls in front, a sealed yard behind, patched in different ages of seal.
      fill(x0 + 3.5, x1 - 3.5, y0 + 3.5, y1 - 3.5, PATH);
      fill(x0 + 7, x1 - 7, y0 + 7, y1 - 7, SEAL);
      for (let i = 0; i < 7; i++) {
        const x = x0 + 10 + r() * (bw - 34), y = y0 + 10 + r() * (bh - 34), v = 0.7 + 0.7 * r();
        fill(x, x + 8 + 14 * r(), y, y + 8 + 14 * r(), [SEAL[0] * v, SEAL[1] * v, SEAL[2] * v]);
      }
      for (const row of carParkRows(b)) for (let x = row.x0; x <= row.x1; x += 2.6) fill(x - 0.12, x + 0.12, row.y - 5, row.y + 5, LINE, 0.8);
    } else {
      // Gardens: the lots of the two streets along x run back to the block's middle; those of the other two streets
      // take its ends. A lawn each, beds and hedges along the fences.
      const END = 26, IN = 6.5, mid = (y0 + y1) / 2;
      const lotAt = (a0: number, a1: number, c0: number, c1: number): void => {
        fill(a0, a1, c0, c1, any(LAWNS));
        const u = r();
        const bx = a0 + r() * Math.max(0, a1 - a0 - 6), by = c0 + r() * Math.max(0, c1 - c0 - 6);
        if (u < 0.6) fill(bx, bx + 2 + 4 * r(), by, by + 2 + 4 * r(), GARDEN, 0.8);
        const fence = r() < 0.45 ? HEDGE : GARDEN;
        fill(a0 - 0.6, a0 + 0.6, c0, c1, fence, 0.75);
        fill(a0, a1, c1 - 0.6, c1 + 0.6, fence, 0.75);
      };
      const LOT = 18;
      for (let x = x0 + END; x < x1 - END; x += LOT) {
        const x2 = Math.min(x + LOT, x1 - END);
        lotAt(x, x2, y0 + IN, mid);
        lotAt(x, x2, mid, y1 - IN);
      }
      for (let y = y0 + IN; y < y1 - IN; y += LOT) {
        const y2 = Math.min(y + LOT, y1 - IN);
        lotAt(x0 + IN, x0 + END, y, y2);
        lotAt(x1 - END, x1 - IN, y, y2);
      }
      // Footpath along each street, behind a grass verge.
      const f0 = 5, f1 = 6.3;
      fill(x0 + f0, x1 - f0, y0 + f0, y0 + f1, PATH);
      fill(x0 + f0, x1 - f0, y1 - f1, y1 - f0, PATH);
      fill(x0 + f0, x0 + f1, y0 + f0, y1 - f0, PATH);
      fill(x1 - f1, x1 - f0, y0 + f0, y1 - f0, PATH);
    }
  }
  clip = true;
  tile = 9;
  // Drives: from the street past the side of each house to the back, some with a paved yard.
  for (const l of plan.lots) {
    const { block: b, side, t, width } = l;
    if (b.shops || r() < 0.15) continue;
    const c = any(DRIVES), w = 2.6 + r(), off = t + driveOffset(t, width), deep = 12 + 14 * r();
    const yard = r() < 0.4 ? 6 : 0;
    const mx = (b.x0 + b.x1) / 2, my = (b.y0 + b.y1) / 2;
    if (side < 2) {
      const s = side === 0 ? 1 : -1, y = side === 0 ? b.y0 : b.y1;
      fill(mx + off - w / 2, mx + off + w / 2, y + s * 3.4, y + s * deep, c);
      if (yard) fill(mx + off - 3, mx + off + 3, y + s * deep, y + s * (deep + yard), c);
    } else {
      const s = side === 2 ? 1 : -1, x = side === 2 ? b.x0 : b.x1;
      fill(x + s * 3.4, x + s * deep, my + off - w / 2, my + off + w / 2, c);
      if (yard) fill(x + s * deep, x + s * (deep + yard), my + off - 3, my + off + 3, c);
    }
  }
  return data;
}

let cache: { plan: TownPlan | null; uniforms: Record<string, { value: unknown }> } | null = null;
/** The map and its frame for the ground shader (a single clear texel without a town). */
export function townGroundUniforms(): Record<string, { value: unknown }> {
  const plan = currentTownPlan();
  if (cache?.plan === plan && cache) return cache.uniforms;
  if (cache) (cache.uniforms.tTownMap.value as THREE.Texture).dispose();
  const size = plan ? TOWN_MAP_SIZE : 1;
  const tex = new THREE.DataTexture(plan ? paintTown(plan) : new Uint8Array(4), size, size, THREE.RGBAFormat);
  tex.name = 'town-ground';
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  const uniforms = {
    tTownMap: { value: tex },
    uTownFrame: { value: plan ? new THREE.Vector4(Math.cos(plan.angle), Math.sin(plan.angle), 1 / (2 * reachOf(plan)), 0) : new THREE.Vector4(1, 0, 0, 0) },
  };
  cache = { plan, uniforms };
  return uniforms;
}
