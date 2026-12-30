// Foliage and bark texture atlas, drawn procedurally with Canvas 2D at start-up (~20 ms).
//
//   UV layout (v up):  [0.0-0.5] x [0.5-1.0]  needle spray (conifer branch card; u runs trunk -> tip)
//                      [0.5-1.0] x [0.5-1.0]  broadleaf bough (centred card)
//                      [0.0-0.5] x [0.0-0.5]  three strips of bark: fissured, birch, smooth gum
//                      [0.5-1.0] x [0.0-0.5]  conifer tufts (centred card)
//
// The foliage tiles are painted as a tree is lit: tufts with sunlit tops over shaded undersides, and deep shade (opaque,
// not holes, which would churn as the viewer moves) between them, so a crown keeps its depth however far its texels are
// averaged. Each tile's mean colour is held (FOLIAGE_MEAN): the terrain's stand-in for distant trees is matched to it.
//
// Another era (Deep Time, flora/index.ts) paints its own contents into the same four quadrants (ERA_ATLAS):
//                      [0.0-0.5] x [0.5-1.0]  scale-leaf spray (araucaria, taxodioid)
//                      [0.5-1.0] x [0.5-1.0]  large broad leaves (platanoid)
//                      [0.0-0.5] x [0.0-0.5]  stringy red-brown bark
//                      [0.5-0.6] x [0.0-0.5]  palm trunk fibre and leaf bases; [0.62-0.87] x [0.01-0.49] palm fan
//
// Transparent texels get the mean colour of the opaque ones of their region (colour dilation), so mipmapping never
// bleeds black into the foliage edges.

import * as THREE from 'three';
import { mulberry32 } from '../noise';
import { isPresent } from '../../era/eraState';

// Foliage cards use their region inset by ~3%, so filtering never reaches the opaque bark regions next to
// them (which showed as thin light lines along card edges).
export const ATLAS = {
  needles: [0.012, 0.515, 0.488, 0.985],
  leaves: [0.515, 0.515, 0.985, 0.985],
  tufts: [0.515, 0.015, 0.985, 0.485],
  bark: [0.006, 0, 0.189, 0.5],
  birch: [0.201, 0, 0.336, 0.5],
  gum: [0.348, 0, 0.494, 0.5],
} as const;

/**
 * Mean linear albedo of the opaque texels of each foliage tile: about 6 % over a plain leaf carpet's, which makes up for
 * the deeper shade in the crowns (treeModels.ts deepAO), so a forest from the air keeps its tone.
 */
const FOLIAGE_MEAN = {
  needles: [0.0186, 0.0418, 0.0165],
  leaves: [0.0402, 0.0855, 0.0317],
} as const;

/** The rects of another era's atlas (see the header): the same quadrants, the last split for the palm. */
export const ERA_ATLAS = {
  needles: ATLAS.needles,
  leaves: ATLAS.leaves,
  bark: [0, 0, 0.5, 0.5],
  palmFibre: [0.5, 0, 0.599, 0.5],
  // The fan's base (petiole end) at u0, mid-height; its tips at u1. Its texels are about 1 : 1.9 (u : v).
  palmFan: [0.622, 0.012, 0.872, 0.488],
} as const;

const S = 512;

/** CSS colour from a linear RGB albedo (the atlas is sRGB encoded). */
function srgb(r: number, g: number, b: number): string {
  const e = (v: number): number => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.min(1, v), 1 / 2.4) - 0.055));
  return `rgb(${e(r)},${e(g)},${e(b)})`;
}

type Rnd = () => number;

/** An irregular closed blob of radius about r. */
function blob(g: CanvasRenderingContext2D, rnd: Rnd, x: number, y: number, r: number, squash = 1): void {
  const n = 11;
  g.beginPath();
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const q = r * (0.8 + 0.35 * rnd());
    g.lineTo(x + Math.cos(a) * q, y + Math.sin(a) * q * squash);
  }
  g.fill();
}

/** Tufts filling a lobed, uneven patch about the tile's centre: [x, y, radius], the upper ones first. */
function tuftLayout(rnd: Rnd, count: number, r0: number, r1: number): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < count; i++) {
    // Sunflower spacing, jittered; the outermost reach unevenly far.
    const f = Math.sqrt((i + 0.5) / count);
    const a = i * 2.39996 + (rnd() - 0.5) * 0.7;
    const r = r0 + (r1 - r0) * rnd();
    const d = Math.min(f * 215 * (0.85 + 0.3 * rnd()), 246 - r);
    out.push([Math.cos(a) * d, Math.sin(a) * d, r]);
  }
  return out.sort((p, q) => p[1] - q[1]);
}

// A shoot of needles: a dark core with needles swept forward off both sides, paler toward the tip.
function needleShoot(g: CanvasRenderingContext2D, rnd: Rnd, x: number, y: number, a: number, len: number, light: number): void {
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  g.strokeStyle = srgb(0.007 * light, 0.015 * light, 0.007 * light);
  g.lineWidth = 7;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x + ca * len * 0.9, y + sa * len * 0.9);
  g.stroke();
  g.lineWidth = 1.7;
  const n = Math.max(6, Math.round(len / 1.5));
  for (let i = 0; i < n; i++) {
    const t = (i + rnd()) / n;
    const side = rnd() < 0.5 ? -1 : 1;
    const b = a + side * (0.5 + 0.45 * rnd()) * (1 - 0.5 * t);
    const l = (9 + 7 * rnd()) * (1 - 0.35 * t);
    const v = light * (0.45 + 0.75 * t) * (0.7 + 0.6 * rnd());
    const px = x + ca * len * t;
    const py = y + sa * len * t;
    g.strokeStyle = srgb((0.022 + 0.008 * t) * v, 0.05 * v, 0.02 * v);
    g.beginPath();
    g.moveTo(px, py);
    g.lineTo(px + Math.cos(b) * l, py + Math.sin(b) * l);
    g.stroke();
  }
}

/** A flat branch seen from above: side shoots in a herringbone off the axis, over the shade beneath it. */
function drawNeedles(g: CanvasRenderingContext2D, rnd: Rnd): void {
  g.lineCap = 'round';
  const half = (t: number): number => S * 0.44 * Math.pow(Math.sin(Math.PI * Math.min(1, t * 1.08 + 0.02)), 0.65) * (1 - 0.5 * t);
  g.fillStyle = srgb(0.006, 0.014, 0.006);
  g.beginPath();
  for (let i = 0; i <= 80; i++) g.lineTo(6 + (i / 80) * (S - 40), S / 2 - half(i / 80) * (0.42 + 0.2 * rnd()));
  for (let i = 80; i >= 0; i--) g.lineTo(6 + (i / 80) * (S - 40), S / 2 + half(i / 80) * (0.42 + 0.2 * rnd()));
  g.fill();
  const pairs = 19;
  for (let k = 0; k < pairs; k++) {
    for (const side of [-1, 1]) {
      const t = (k + 0.2 + 0.5 * rnd()) / pairs;
      const a = side * (0.75 + 0.3 * rnd()) * (1 - 0.35 * t);
      const len = Math.min((half(t) / Math.sin(Math.abs(a))) * (0.72 + 0.35 * rnd()), (S - 26 - t * (S - 40)) / Math.cos(a));
      const x = 6 + t * (S - 40);
      const light = 0.75 + 0.5 * rnd();
      needleShoot(g, rnd, x, S / 2, a, len, light);
      // Twigs off the longer shoots.
      if (len > 70) {
        for (const f of [0.35, 0.6]) needleShoot(g, rnd, x + Math.cos(a) * len * f, S / 2 + Math.sin(a) * len * f, a - side * (0.5 + 0.25 * rnd()), len * 0.32, light);
      }
    }
  }
  needleShoot(g, rnd, 6, S / 2, 0, S - 34, 0.9);
}

/** Bunches of needles at the ends of a pine's or cypress's twigs, each fanning up and out. */
function drawTufts(g: CanvasRenderingContext2D, rnd: Rnd): void {
  g.save();
  g.translate(S / 2, S / 2);
  g.lineCap = 'round';
  const tufts = tuftLayout(rnd, 24, 48, 72);
  g.fillStyle = srgb(0.006, 0.013, 0.006);
  for (const [x, y, r] of tufts) blob(g, rnd, x, y, r * 0.8);
  for (const [x, y, r] of tufts) {
    const base = 0.7 + 0.5 * rnd();
    g.fillStyle = srgb(0.007, 0.016, 0.007);
    blob(g, rnd, x, y + r * 0.2, r * 0.68, 0.8);
    const shoots = 12;
    for (let i = 0; i < shoots; i++) {
      // Downward shoots first (in shade), the upward ones over them.
      const f = i / (shoots - 1);
      const a = Math.PI / 2 + (i % 2 === 0 ? 1 : -1) * (0.25 + f * (Math.PI - 0.25)) + (rnd() - 0.5) * 0.25;
      const up = 0.5 - 0.5 * Math.sin(a);
      needleShoot(g, rnd, x + Math.cos(a) * r * 0.12, y + Math.sin(a) * r * 0.12, a, r * (0.7 + 0.25 * rnd()), base * (0.4 + 0.95 * up));
    }
  }
  g.restore();
}

/** A bough of broad leaves: tufts of them, each lit from above and dark below, twigs of leaves breaking its outline. */
function drawLeaves(g: CanvasRenderingContext2D, rnd: Rnd): void {
  g.save();
  g.translate(S / 2, S / 2);
  const tufts = tuftLayout(rnd, 21, 50, 80);
  g.fillStyle = srgb(0.009, 0.02, 0.007);
  for (const [x, y, r] of tufts) blob(g, rnd, x, y, r * 0.72);
  const leaf = (x: number, y: number, a: number, l: number, w: number): void => {
    const c = Math.cos(a);
    const s = Math.sin(a);
    g.beginPath();
    g.moveTo(x - c * l, y - s * l);
    g.quadraticCurveTo(x - s * w, y + c * w, x + c * l, y + s * l);
    g.quadraticCurveTo(x + s * w, y - c * w, x - c * l, y - s * l);
    g.fill();
  };
  for (const [x, y, r] of tufts) {
    const base = 0.75 + 0.45 * rnd();
    const age = rnd();
    g.fillStyle = srgb(0.008, 0.017, 0.006);
    blob(g, rnd, x, y + r * 0.25, r * 0.7, 0.8);
    const n = Math.round(r * r * 0.05);
    for (let i = 0; i < n; i++) {
      // From the shaded underside up to the sunlit top.
      const a = rnd() * Math.PI * 2;
      const d = Math.sqrt(rnd()) * (rnd() < 0.12 ? 1.12 : 0.95);
      const h = -Math.sin(a) * d;
      if (rnd() > 0.5 + 0.9 * (i / n) + 0.6 * h) continue;
      const px = x + Math.cos(a) * d * r;
      const py = y + Math.sin(a) * d * r;
      if (Math.hypot(px, py) > 248) continue;
      const light = base * (0.3 + 0.95 * Math.max(0, Math.min(1, 0.5 + 0.5 * h))) * (0.6 + 0.5 * (i / n));
      const v = light * (0.7 + 0.6 * rnd());
      const hue = 0.6 * age + 0.4 * rnd();
      g.fillStyle = srgb((0.026 + 0.018 * hue) * v, 0.08 * v, (0.032 - 0.012 * hue) * v);
      leaf(px, py, a + (rnd() - 0.5) * 2.2, 6.5 + 4 * rnd(), 5 + 2.5 * rnd());
    }
  }
  g.restore();
}

/** Bark strips, w px wide (the way round the trunk) by S (up it). */
function drawFissuredBark(g: CanvasRenderingContext2D, rnd: Rnd, w: number): void {
  g.fillStyle = srgb(0.075, 0.06, 0.046);
  g.fillRect(0, 0, w, S);
  for (let i = 0; i < 700; i++) {
    const dark = rnd() < 0.55;
    const v = dark ? 0.018 + 0.02 * rnd() : 0.1 + 0.07 * rnd();
    g.strokeStyle = srgb(v, v * 0.84, v * 0.68);
    g.globalAlpha = 0.75;
    g.lineWidth = dark ? 1.5 + 2.5 * rnd() : 2 + 3 * rnd();
    const x = rnd() * w;
    const y = rnd() * S;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rnd() - 0.5) * 9, y + 12 + 16 * rnd());
    g.lineTo(x + (rnd() - 0.5) * 9, y + 30 + 26 * rnd());
    g.stroke();
  }
  g.globalAlpha = 1;
}

function drawBirchBark(g: CanvasRenderingContext2D, rnd: Rnd, w: number): void {
  g.fillStyle = srgb(0.38, 0.36, 0.32);
  g.fillRect(0, 0, w, S);
  // Weathered bands round the trunk, fine dark lenticels, and the black scars where branches were.
  for (let i = 0; i < 90; i++) {
    const v = 0.2 + 0.24 * rnd();
    g.fillStyle = srgb(v, v * 0.93, v * 0.82);
    g.globalAlpha = 0.35;
    g.fillRect(rnd() * w - 30, rnd() * S, 30 + 90 * rnd(), 4 + 16 * rnd());
  }
  g.globalAlpha = 0.8;
  for (let i = 0; i < 230; i++) {
    g.fillStyle = srgb(0.05, 0.045, 0.04);
    g.fillRect(rnd() * w - 6, rnd() * S, 5 + 22 * rnd(), 1 + 1.6 * rnd());
  }
  for (let i = 0; i < 11; i++) {
    g.fillStyle = srgb(0.03, 0.027, 0.024);
    blob(g, rnd, rnd() * w, rnd() * S, 8 + 9 * rnd(), 0.6);
  }
  g.globalAlpha = 1;
}

function drawGumBark(g: CanvasRenderingContext2D, rnd: Rnd, w: number): void {
  // Smooth, shed in long ribbons: grey, cream and tan streaks up the trunk.
  g.fillStyle = srgb(0.235, 0.21, 0.175);
  g.fillRect(0, 0, w, S);
  for (let i = 0; i < 170; i++) {
    const v = 0.11 + 0.24 * rnd();
    const warm = rnd();
    g.fillStyle = srgb(v, v * (0.94 - 0.14 * warm), v * (0.84 - 0.28 * warm));
    g.globalAlpha = 0.55;
    const x = rnd() * w;
    const y = rnd() * S - 60;
    const l = 60 + 190 * rnd();
    const h = 3 + 10 * rnd();
    g.beginPath();
    g.moveTo(x, y);
    g.quadraticCurveTo(x + h, y + l / 2, x + (rnd() - 0.5) * 10, y + l);
    g.quadraticCurveTo(x - h, y + l / 2, x, y);
    g.fill();
  }
  g.globalAlpha = 1;
}

/** Scale the opaque texels of the tile at canvas pixels (x0, y0) to a mean linear albedo. */
function holdMean(d: Uint8ClampedArray, x0: number, y0: number, target: readonly number[]): void {
  const lin = (v: number): number => (v <= 10.31475 ? v / 3294.6 : Math.pow((v / 255 + 0.055) / 1.055, 2.4));
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = y0; y < y0 + S; y++) {
    for (let x = x0; x < x0 + S; x++) {
      const i = (y * 2 * S + x) * 4;
      if (d[i + 3] <= 128) continue;
      n++;
      for (let c = 0; c < 3; c++) sum[c] += lin(d[i + c]);
    }
  }
  if (n === 0) return;
  for (let c = 0; c < 3; c++) {
    const k = (target[c] * n) / sum[c];
    const lut = Uint8Array.from({ length: 256 }, (_, v) => {
      const l = lin(v) * k;
      return Math.min(255, Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(Math.min(1, l), 1 / 2.4) - 0.055)));
    });
    for (let y = y0; y < y0 + S; y++) for (let x = x0; x < x0 + S; x++) d[(y * 2 * S + x) * 4 + c] = lut[d[(y * 2 * S + x) * 4 + c]];
  }
}

export function createFoliageAtlas(renderer: THREE.WebGLRenderer): THREE.DataTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 2 * S;
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const rnd = mulberry32(77);
  if (!isPresent()) return eraAtlas(renderer, canvas, g, rnd);
  // Canvas y runs down; the atlas UVs above have v up, so the top half of the canvas is v in [0.5, 1].
  region(g, 0, 0, S, S, () => drawNeedles(g, rnd));
  region(g, S, 0, S, S, () => drawLeaves(g, rnd));
  region(g, S, S, S, S, () => drawTufts(g, rnd));
  region(g, 0, S, 200, S, () => drawFissuredBark(g, rnd, 200));
  region(g, 200, S, 150, S, () => drawBirchBark(g, rnd, 150));
  region(g, 350, S, 162, S, () => drawGumBark(g, rnd, 162));

  const img = g.getImageData(0, 0, 2 * S, 2 * S);
  const d = img.data;
  holdMean(d, 0, 0, FOLIAGE_MEAN.needles);
  holdMean(d, S, 0, FOLIAGE_MEAN.leaves);
  holdMean(d, S, S, FOLIAGE_MEAN.needles);
  // Colour dilation per region: transparent texels take the mean colour of the opaque texels of their own
  // quadrant (needles, leaves), so filtering at a card's alpha edge blends toward the foliage colour
  // instead of a bark-tinted average (which drew a dark outline around every crown).
  dilate(d, 0, 0, S, S);
  dilate(d, S, 0, 2 * S, S);
  dilate(d, S, S, 2 * S, 2 * S);
  const tex = atlasTexture(renderer, d);
  fadedMips(tex);
  return tex;
}

/** Contrast left within the foliage tiles at each mip level (the last for all coarser ones). */
const MIP_CONTRAST = [1, 1, 0.8, 0.55, 0.35];

/**
 * The atlas's own mip chain: averaged as the GPU would (linear light), but with the foliage tiles' light and dark fading
 * toward their mean colour level by level. Leaf and tuft contrast is wanted up close; on trees a few dozen pixels tall
 * (and in the impostors, baked from the coarse levels) it only sparkles as the viewer moves.
 */
function fadedMips(tex: THREE.DataTexture): void {
  const lin = Float32Array.from({ length: 256 }, (_, v) => (v <= 10 ? v / 3294.6 : Math.pow((v / 255 + 0.055) / 1.055, 2.4)));
  const enc = Uint8Array.from({ length: 4097 }, (_, i) => {
    const l = i / 4096;
    return Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055));
  });
  const base = tex.image.data as Uint8Array;
  let w = 2 * S;
  let src = new Float32Array(w * w * 4);
  for (let i = 0; i < src.length; i++) src[i] = i % 4 === 3 ? base[i] : lin[base[i]];
  const mips: Array<{ data: Uint8Array; width: number; height: number }> = [{ data: base, width: w, height: w }];
  for (let level = 1; w > 1; level++) {
    const n = w >> 1;
    const dst = new Float32Array(n * n * 4);
    const out = new Uint8Array(n * n * 4);
    const keep = MIP_CONTRAST[Math.min(level, MIP_CONTRAST.length - 1)];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const o = (y * n + x) * 4;
        const i = (2 * y * w + 2 * x) * 4;
        // v = 0 is the first row: needles above on the left, leaves above on the right, tufts below on the right.
        const upper = y >= n >> 1;
        const right = x >= n >> 1;
        const mean = !upper && !right ? null : upper && right ? FOLIAGE_MEAN.leaves : FOLIAGE_MEAN.needles;
        for (let c = 0; c < 4; c++) {
          const v = (src[i + c] + src[i + 4 + c] + src[i + w * 4 + c] + src[i + w * 4 + 4 + c]) / 4;
          dst[o + c] = v;
          out[o + c] = c === 3 ? Math.round(v) : enc[Math.round(4096 * Math.min(1, mean ? mean[c] + keep * (v - mean[c]) : v))];
        }
      }
    }
    mips.push({ data: out, width: n, height: n });
    src = dst;
    w = n;
  }
  tex.mipmaps = mips as unknown as THREE.DataTexture['mipmaps'];
  tex.generateMipmaps = false;
}

function atlasTexture(renderer: THREE.WebGLRenderer, d: Uint8ClampedArray): THREE.DataTexture {
  // Flip rows so v = 0 is the bottom of the image (DataTexture uploads without flipping).
  const flipped = new Uint8Array(d.length);
  const row = 2 * S * 4;
  for (let y = 0; y < 2 * S; y++) flipped.set(d.subarray(y * row, (y + 1) * row), (2 * S - 1 - y) * row);
  const tex = new THREE.DataTexture(flipped, 2 * S, 2 * S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  tex.needsUpdate = true;
  return tex;
}

// ------------------------------------------------------------------------------------------------ eras

/** Colour dilation of one region (canvas pixels [x0, x1) x [y0, y1)), as for the present quadrants. */
function dilate(d: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number): void {
  let r = 0;
  let gg = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * 2 * S + x) * 4;
      if (d[i + 3] > 128) {
        r += d[i];
        gg += d[i + 1];
        b += d[i + 2];
        n++;
      }
    }
  }
  if (n === 0) return;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * 2 * S + x) * 4;
      if (d[i + 3] < 8) {
        d[i] = r / n;
        d[i + 1] = gg / n;
        d[i + 2] = b / n;
        d[i + 3] = 0;
      }
    }
  }
}

/**
 * Paint one atlas region at canvas pixels (x, y), clipped to its w x h rect so no stroke can bleed into a
 * neighbouring region (the scale-spray ropes sweep forward past the needle quadrant's right edge).
 */
function region(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, draw: () => void): void {
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.translate(x, y);
  draw();
  g.restore();
}

function eraAtlas(renderer: THREE.WebGLRenderer, canvas: HTMLCanvasElement, g: CanvasRenderingContext2D, rnd: () => number): THREE.DataTexture {
  const fibre = Math.round(0.2 * S);
  const fan = Math.round(0.24 * S);
  region(g, 0, 0, S, S, () => drawScaleSpray(g, rnd));
  region(g, S, 0, S, S, () => drawBigLeaves(g, rnd));
  region(g, 0, S, S, S, () => drawStringyBark(g, rnd));
  region(g, S, S, fibre, S, () => drawPalmFibre(g, rnd, fibre));
  region(g, S + fan, S, S - fan, S, () => drawPalmFan(g, rnd, 258, S));
  const d = g.getImageData(0, 0, canvas.width, canvas.height).data;
  dilate(d, 0, 0, S, S);
  dilate(d, S, 0, 2 * S, S);
  dilate(d, 0, S, S, 2 * S);
  dilate(d, S, S, S + Math.round(0.2 * S), 2 * S);
  dilate(d, S + Math.round(0.2 * S), S, 2 * S, 2 * S);
  return atlasTexture(renderer, d);
}

/**
 * Araucarian / taxodioid foliage: a flat spray of rope-like branchlets clothed in overlapping scale leaves
 * (u runs trunk -> tip, as the needle spray). Darker and glossier than spruce needles.
 */
function drawScaleSpray(g: CanvasRenderingContext2D, rnd: () => number): void {
  const half = (t: number): number => S * 0.42 * Math.pow(Math.sin(Math.PI * Math.min(1, t * 1.06)), 0.6) * (1 - 0.4 * t);
  // A narrow dark band along the axis only: the spray stays lacy, with sky between its ropes.
  g.fillStyle = srgb(0.012, 0.026, 0.012);
  g.beginPath();
  for (let i = 0; i <= 40; i++) g.lineTo(8 + (i / 40) * (S - 24), S / 2 - half(i / 40) * 0.18);
  for (let i = 40; i >= 0; i--) g.lineTo(8 + (i / 40) * (S - 24), S / 2 + half(i / 40) * 0.18);
  g.fill();
  // Branchlets: ropes swept forward off the axis, each a chain of overlapping scale leaves (glossy upper rim),
  // thinning to the tip, some forking once.
  const rope = (x0: number, y0: number, a0: number, len: number, w0: number): void => {
    let x = x0;
    let y = y0;
    const steps = Math.max(3, Math.round(len / 6));
    for (let st = 0; st < steps; st++) {
      const f = st / steps;
      const a = a0 * (1 - 0.35 * f) + (rnd() - 0.5) * 0.18;
      x += Math.cos(a) * 6;
      y += Math.sin(a) * 6;
      const w = w0 * (1 - 0.55 * f);
      const v = 0.75 + 0.5 * rnd();
      g.fillStyle = srgb(0.02 * v, 0.046 * v, 0.022 * v);
      g.beginPath();
      g.ellipse(x, y, w, w * 0.62, a, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = srgb(0.045 * v, 0.085 * v, 0.04 * v);
      g.lineWidth = 1.4;
      g.beginPath();
      g.ellipse(x, y, w * 0.78, w * 0.45, a, Math.PI * 1.1, Math.PI * 1.9);
      g.stroke();
    }
  };
  const ropes = 64;
  for (let k = 0; k < ropes; k++) {
    const t0 = 0.03 + 0.92 * (k / ropes) + 0.015 * rnd();
    const side = k % 2 === 0 ? 1 : -1;
    const a0 = side * (0.55 + 0.4 * rnd());
    const len = (half(t0) / Math.sin(Math.abs(a0))) * (0.75 + 0.3 * rnd());
    const x0 = 8 + t0 * (S - 24);
    rope(x0, S / 2, a0, len, 6.5);
    // A fork part-way out.
    if (rnd() < 0.5) {
      const f = 0.35 + 0.3 * rnd();
      rope(x0 + Math.cos(a0) * len * f, S / 2 + Math.sin(a0) * len * f, a0 * 0.4, len * (1 - f) * 0.9, 5);
    }
  }
  // The axis rope itself, to the tip.
  rope(4, S / 2, 0, S * 0.92, 8);
  g.strokeStyle = '#3a2618';
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(4, S / 2);
  g.lineTo(S * 0.6, S / 2);
  g.stroke();
}

/** Platanoid / magnolialean foliage: a lobed cluster of fewer, larger leaves, palmately lobed or entire. */
function drawBigLeaves(g: CanvasRenderingContext2D, rnd: () => number): void {
  g.save();
  g.translate(S / 2, S / 2);
  const lobes: Array<[number, number, number]> = [[0, 0, 160]];
  for (let i = 0; i < 5; i++) {
    const a = rnd() * Math.PI * 2;
    lobes.push([Math.cos(a) * 105, Math.sin(a) * 105, 95 + 45 * rnd()]);
  }
  g.strokeStyle = '#3b2c1e';
  for (let i = 0; i < 6; i++) {
    const a = -Math.PI / 2 + (rnd() - 0.5) * 2.6;
    g.lineWidth = 5;
    g.beginPath();
    g.moveTo(0, 80);
    g.lineTo(Math.cos(a) * 180, 80 + Math.sin(a) * 180);
    g.stroke();
  }
  const N = 520;
  for (let i = 0; i < N; i++) {
    const [cx, cy, r] = lobes[Math.floor(rnd() * lobes.length)];
    const rr = r * Math.sqrt(rnd());
    const a = rnd() * Math.PI * 2;
    const x = cx + Math.cos(a) * rr;
    const y = cy + Math.sin(a) * rr;
    if (Math.hypot(x, y) > 240) continue;
    const light = 0.55 + 0.3 * (-y / 250) + 0.3 * rnd() + 0.25 * (i / N);
    const v = (0.75 + 0.5 * rnd()) * light;
    const hue = rnd();
    g.fillStyle = srgb((0.022 + 0.014 * hue) * v, 0.082 * v, (0.03 - 0.008 * hue) * v);
    g.save();
    g.translate(x, y);
    g.rotate(rnd() * Math.PI * 2);
    const L = 20 + 12 * rnd();
    g.beginPath();
    if (rnd() < 0.55) {
      // Palmate, plane-like: three to five pointed lobes.
      const n = rnd() < 0.5 ? 3 : 5;
      for (let k = 0; k <= n * 2; k++) {
        const ang = -Math.PI / 2 + ((k / (n * 2)) - 0.5) * Math.PI * 1.5;
        const rad = k % 2 === 0 ? L : L * 0.45;
        g.lineTo(Math.cos(ang) * rad, Math.sin(ang) * rad + L * 0.35);
      }
    } else {
      // Entire, magnolia-like: a long glossy oval.
      g.moveTo(-L, 0);
      g.quadraticCurveTo(0, -L * 0.55, L, 0);
      g.quadraticCurveTo(0, L * 0.55, -L, 0);
    }
    g.closePath();
    g.fill();
    // Gloss on the upper half.
    g.fillStyle = 'rgba(255,255,235,0.09)';
    g.beginPath();
    g.ellipse(0, -L * 0.1, L * 0.55, L * 0.22, 0, Math.PI, Math.PI * 2);
    g.fill();
    g.restore();
  }
  g.restore();
}

/** Fibrous, stringy red-brown bark (taxodioids, araucarians, broadleaves alike, told apart by tint). */
function drawStringyBark(g: CanvasRenderingContext2D, rnd: () => number): void {
  g.fillStyle = '#5a3d2b';
  g.fillRect(0, 0, S, S);
  for (let i = 0; i < 420; i++) {
    const x = rnd() * S;
    const y = rnd() * S;
    const dark = rnd() < 0.55;
    g.fillStyle = dark ? `rgba(28,16,10,${0.35 + 0.4 * rnd()})` : `rgba(150,105,78,${0.2 + 0.3 * rnd()})`;
    g.fillRect(x, y, 1.5 + 3 * rnd(), 40 + 120 * rnd());
  }
}

/** Palm trunk (w px wide strip of the quadrant): criss-crossed leaf-base "boots" over grey-brown fibre. */
function drawPalmFibre(g: CanvasRenderingContext2D, rnd: () => number, w: number): void {
  g.fillStyle = '#6a5a46';
  g.fillRect(0, 0, w, S);
  for (let i = 0; i < 900; i++) {
    g.strokeStyle = `rgba(${40 + 60 * rnd()},${32 + 45 * rnd()},${22 + 30 * rnd()},0.6)`;
    g.lineWidth = 1;
    const x = rnd() * w;
    const y = rnd() * S;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rnd() - 0.5) * 10, y + 6 + 10 * rnd());
    g.stroke();
  }
  // Rows of split leaf bases, alternating, each a V opening upward.
  const rows = 22;
  for (let r = 0; r < rows; r++) {
    const y = (r + 0.5) * (S / rows);
    for (let k = 0; k < 2; k++) {
      const x = ((k + (r % 2) * 0.5) / 2) * w + w * 0.25;
      g.fillStyle = `rgba(35,26,18,${0.55 + 0.3 * rnd()})`;
      g.beginPath();
      g.moveTo(x, y + 9);
      g.lineTo(x - w * 0.22, y - 10);
      g.lineTo(x - w * 0.12, y - 10);
      g.lineTo(x, y + 2);
      g.lineTo(x + w * 0.12, y - 10);
      g.lineTo(x + w * 0.22, y - 10);
      g.closePath();
      g.fill();
    }
  }
}

/**
 * A costapalmate fan frond seen from above (w x h px): the petiole enters at the left middle; pleated
 * segments radiate over ~150 degrees, splitting into drooping threads at the tips (u runs base -> tip).
 */
function drawPalmFan(g: CanvasRenderingContext2D, rnd: () => number, w: number, h: number): void {
  const ox = 6;
  const oy = h / 2;
  const R = Math.min(w - 12, h * 0.5 - 6);
  const segs = 30;
  const spread = (150 * Math.PI) / 180;
  for (let k = 0; k < segs; k++) {
    const a = -spread / 2 + (spread * (k + 0.5)) / segs;
    const half = (spread / segs) * 0.5;
    const len = R * (0.82 + 0.18 * Math.cos(a * 0.9)) * (0.93 + 0.07 * rnd());
    const split = len * (0.72 + 0.08 * rnd());
    // Alternate pleats: the upward fold lit, the downward one shaded.
    const v = (k % 2 === 0 ? 1.15 : 0.75) * (0.85 + 0.3 * rnd());
    g.fillStyle = srgb(0.034 * v, 0.07 * v, 0.03 * v);
    g.beginPath();
    g.moveTo(ox + Math.cos(a) * 6, oy + Math.sin(a) * 6);
    g.lineTo(ox + Math.cos(a - half) * split, oy + Math.sin(a - half) * split);
    g.lineTo(ox + Math.cos(a) * len, oy + Math.sin(a) * len);
    g.lineTo(ox + Math.cos(a + half) * split, oy + Math.sin(a + half) * split);
    g.closePath();
    g.fill();
    // The free tip splits into two threads.
    g.strokeStyle = srgb(0.04 * v, 0.07 * v, 0.03 * v);
    g.lineWidth = 2;
    for (const s of [-0.4, 0.4]) {
      g.beginPath();
      g.moveTo(ox + Math.cos(a) * split, oy + Math.sin(a) * split);
      g.lineTo(ox + Math.cos(a + half * s) * (len + 6), oy + Math.sin(a + half * s) * (len + 6));
      g.stroke();
    }
    // Pleat crease.
    g.strokeStyle = srgb(0.06 * v, 0.1 * v, 0.045 * v);
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(ox + Math.cos(a) * 8, oy + Math.sin(a) * 8);
    g.lineTo(ox + Math.cos(a) * split, oy + Math.sin(a) * split);
    g.stroke();
  }
  // The costa (the midrib running into the blade) and the hastula.
  g.strokeStyle = srgb(0.07, 0.08, 0.04);
  g.lineWidth = 5;
  g.beginPath();
  g.moveTo(0, oy);
  g.lineTo(ox + R * 0.35, oy);
  g.stroke();
}
