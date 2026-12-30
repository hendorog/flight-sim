// The layout of the valley town and the villages: streets, blocks, lots, buildings and garden trees, worked out from
// the terrain and the world seed alone. Three users draw the same plan: valley.ts builds the streets, lamps and
// buildings, the tree workers plant the gardens (terrain/vegetation/placement.ts) and townGround.ts paints the lots.
//
// The town's street and lot draws come from one random stream in a fixed order, and the farmsteads that follow it in
// valley.ts go on from where it ends: a draw added to or taken from that stream moves every farm. How a building looks
// therefore comes from a stream of its own (lookOf).
//
// Pure and three.js-free (runs in the workers).

import { AIRPORT, runwayCoords } from '../../core/world';
import { smoothstep } from '../../core/math';
import { seeded, worldSeed } from '../worldSeed';
import { era } from '../era/eraState';
import { fieldCoords, generatedAirfields } from '../airfields';
import { makeSample, sampleTerrain, terrainHeight } from '../terrain/heightfield';
import { reservoirLevelAt } from '../terrain/corridorMask';
import { onRoadVerge, regionalRoads, villageSites } from '../terrain/roads';
import { townSite } from '../terrain/townMask';
import { rng } from './noise';

export type HeightFn = (north: number, east: number) => number;

const WATER_LEVEL = 1;
const MAX_BUILD_SLOPE = 0.12;
/** Radius of a village cul-de-sac's turning head, m. */
export const HEAD_RADIUS = 9;
/** Nominal street spacing, m. */
const BLOCK = 90;
/** Blocks whose middle is within this of the centre have the larger buildings, m. */
const CORE_RADIUS = 200;

/** Street lighting by road class: see valley.ts STREET_CLASSES (which this is). */
export const STREET_CLASSES = {
  main: { cd: 12000, spacing: 34, litShare: 1, ledShare: 0.35 },
  collector: { cd: 9000, spacing: 45, litShare: 1, ledShare: 0.3 },
  residential: { cd: 4500, spacing: 58, litShare: 0.8, ledShare: 0.2 },
} as const;

export type RoofShape = 'gable' | 'hip';

/** One building part: a box with an optional pitched roof, its ridge along `w`. Colours are sRGB hex. */
export interface Part {
  north: number;
  east: number;
  /** Bearing of the `w` side, rad (north toward east). */
  rot: number;
  w: number;
  d: number;
  /** Wall height above the highest corner. */
  h: number;
  color: number;
  /** The flat roof's colour (parts without a pitched one). */
  flat?: number;
  roof?: { h: number; color: number; shape: RoofShape };
  /** Among garden trees (far away, where those are not drawn, it takes some of their colour). */
  garden?: boolean;
  /** Facade window grid (false for barns and sheds). */
  windows: boolean;
}

/** Keep clear of the airfield, its approach corridors and the traffic pattern's final legs. */
export function nearAirport(north: number, east: number, margin: number): boolean {
  const { along, across } = runwayCoords(north, east);
  const hl = AIRPORT.runway.length / 2, fm = AIRPORT.flatMargin;
  if (Math.abs(along) < hl + fm + margin && Math.abs(across) < AIRPORT.runway.width / 2 + fm + margin) return true;
  if (Math.abs(across) < 350 && Math.abs(along) < hl + 4500) return true;
  // The generated fields (airfields.ts): their flat area and the first 2.5 km of each approach.
  for (const f of generatedAirfields()) {
    if (Math.hypot(north - f.north, east - f.east) > f.length / 2 + 2500 + f.flatMargin + margin) continue;
    const c = fieldCoords(f, north, east);
    const fl = f.length / 2;
    if (Math.abs(c.along) < fl + f.flatMargin + margin && Math.abs(c.across) < f.width / 2 + f.flatMargin + margin) return true;
    if (Math.abs(c.across) < 200 && Math.abs(c.along) < fl + 2500) return true;
  }
  return false;
}

/** The ground tests for one height function: slope, clear of water and riverbeds, fit to build on. */
export function groundTests(heightAt: HeightFn) {
  const slope = (n: number, e: number, s: number): number => {
    const hx = heightAt(n + s, e) - heightAt(n - s, e);
    const hy = heightAt(n, e + s) - heightAt(n, e - s);
    return Math.hypot(hx, hy) / (2 * s);
  };
  const useRealTerrain = heightAt === terrainHeight;
  const sample = makeSample();
  const clearOfWaterAndBed = (n: number, e: number, minClearAbove: number, bedMargin: number): boolean => {
    if (reservoirLevelAt(n, e) !== -Infinity) return false;
    if (!useRealTerrain) return heightAt(n, e) > WATER_LEVEL + minClearAbove;
    sampleTerrain(n, e, sample);
    if (sample.ground <= WATER_LEVEL + minClearAbove) return false;
    if (sample.ground <= Math.max(sample.standing, sample.river) + minClearAbove) return false;
    if (sample.riverHalfWidth > 0 && sample.riverDist < sample.riverHalfWidth + bedMargin) return false;
    return true;
  };
  const buildable = (n: number, e: number, bedMargin = 22): boolean =>
    clearOfWaterAndBed(n, e, 1, bedMargin) && slope(n, e, 15) < MAX_BUILD_SLOPE;
  return { slope, clearOfWaterAndBed, buildable };
}

// ------------------------------------------------------------------------------------------ buildings

/** Weatherboard, render and brick. */
export const WALLS = [0xcfc8b8, 0xb9b09c, 0x96664e, 0xaaa9a2, 0x84584a, 0x99a0a4, 0xb6a184];
const SHOP_WALLS = [0xb0a48e, 0x8f7a6a, 0xb5b4ac, 0x84776a, 0xa08f7a];
/** Painted and weathered corrugated iron, and tiles. */
export const ROOFS = [0x53565a, 0x5c3a33, 0x3f4246, 0x6d4a3e, 0x59645a, 0x848787, 0x63584e, 0x4a4c50];
const FLAT_ROOFS = [0x5c5d5e, 0x77787a, 0x4a4b4d, 0x86857f];

/** The random stream of a building's looks, from where it stands. */
function lookOf(north: number, east: number): () => number {
  return rng(seeded((Math.imul(Math.round(north * 4), 73856093) ^ Math.imul(Math.round(east * 4), 19349663)) >>> 0));
}
const choose = (list: number[], u: number): number => list[Math.floor(u * list.length)];

/** Buildings already standing (centre and half diagonal), so none overlaps another. */
export class Occupied {
  private readonly list: { n: number; e: number; r: number }[] = [];
  free(n: number, e: number, r: number): boolean {
    return this.list.every((t) => Math.hypot(t.n - n, t.e - e) >= t.r + r);
  }
  add(n: number, e: number, r: number): void {
    this.list.push({ n, e, r });
  }
}
const halfDiagonal = (w: number, d: number): number => 0.5 * Math.hypot(w, d);

/**
 * A house: the main range along the street, on many of them a wing at right angles behind it, and in some back
 * gardens a garage or shed. `back` is the side of the garden: 1 toward +90 deg from `rot`, -1 the other way.
 */
export function houseParts(n: number, e: number, rot: number, back: number, w: number, d: number, twoStorey: boolean, taken: Occupied): Part[] {
  const u = lookOf(n, e);
  const c = Math.cos(rot), s = Math.sin(rot);
  const at = (x: number, y: number) => ({ north: n + x * c - y * s, east: e + x * s + y * c });
  const h = twoStorey ? 5.4 : 2.9;
  const color = choose(WALLS, u());
  const roofColor = choose(ROOFS, u());
  const shape: RoofShape = u() < 0.45 ? 'hip' : 'gable';
  const pitch = 0.42 + 0.2 * u();
  const parts: Part[] = [{ north: n, east: e, rot, w, d, h, color, roof: { h: (pitch * d) / 2, color: roofColor, shape }, windows: true, garden: true }];
  const wing = u() < 0.5, wd = 5.2 + 1.4 * u(), reach = 3.5 + 3 * u(), end = u() < 0.5 ? -1 : 1;
  if (wing && w > wd + 2) {
    // From under the main ridge out past the back wall.
    const len = d / 2 + reach, y = back * (len / 2);
    const p = at(end * (w / 2 - wd / 2 - 0.2), y);
    const tip = at(end * (w / 2 - wd / 2 - 0.2), back * (d / 2 + reach / 2));
    if (taken.free(tip.north, tip.east, 3.2)) {
      parts.push({ ...p, rot: rot + Math.PI / 2, w: len, d: wd, h: h - 0.15, color, roof: { h: (pitch * wd) / 2, color: roofColor, shape: 'gable' }, windows: true, garden: true });
      taken.add(tip.north, tip.east, 3.2);
    }
  }
  const shed = u() < 0.55, sx = (u() - 0.5) * 10, sy = d / 2 + 9 + 4 * u(), sw = 4 + 3 * u(), sd = 3.4 + 1.6 * u(), sc = u(), sr = u();
  if (shed) {
    const p = at(sx, back * sy);
    if (taken.free(p.north, p.east, halfDiagonal(sw, sd))) {
      parts.push({ ...p, rot, w: sw, d: sd, h: 2.3, color: choose(WALLS, sc), roof: { h: 0.7, color: choose(ROOFS, sr), shape: 'gable' }, windows: false, garden: true });
      taken.add(p.north, p.east, halfDiagonal(sw, sd));
    }
  }
  return parts;
}

/** A shop, office, hall or workshop of the middle of town: one or two storeys, flat or low-pitched iron roof. */
function shopParts(n: number, e: number, rot: number, w: number, d: number): Part[] {
  const u = lookOf(n, e);
  const storeys = u() < 0.55 ? 1 : u() < 0.93 ? 2 : 3;
  const h = 2.8 * storeys + 0.7;
  const color = choose(SHOP_WALLS, u());
  const pitched = u() < 0.55;
  const flat = choose(FLAT_ROOFS, u());
  const roof = { h: 0.09 * d + 0.6 * u(), color: choose(ROOFS, u()), shape: 'gable' as const };
  return [{ north: n, east: e, rot, w, d, h, color, ...(pitched ? { roof } : { flat }), windows: true }];
}

// ----------------------------------------------------------------------------------------------- town

/** 0 left as paddock, 1 built up, 2 park or playing field. */
export type BlockUse = 0 | 1 | 2;

export interface TownBlock {
  kx: number;
  ky: number;
  /** Its bounding streets' centre lines (town coordinates), m. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  use: BlockUse;
  /** Shops and offices with a sealed yard behind them. */
  shops: boolean;
}

export interface TownStreet {
  axis: 0 | 1;
  /** Its coordinate across, and its two ends along, m. */
  c: number;
  lo: number;
  hi: number;
  k: number;
  main: boolean;
  lit: boolean;
  spacing: number;
  first: number;
  led: boolean;
  cd: number;
}

/** A building lot with something on it: the middle of its building and its street side, in town coordinates. */
export interface TownLot {
  block: TownBlock;
  /** 0, 1: on the street at y0, y1; 2, 3: at x0, x1. */
  side: number;
  /** Along the street from the block's middle, m. */
  t: number;
  width: number;
}

export interface TownPlan {
  north: number;
  east: number;
  /** The street grid's bearing, rad. */
  angle: number;
  radius: number;
  blocks: TownBlock[];
  streets: TownStreet[];
  /** Whether houses may stand there: dry, gentle ground clear of the airfields' approaches (town coordinates). */
  usable(x: number, y: number): boolean;
  lots: TownLot[];
  parts: Part[];
  cars: Car[];
  /** Floodlit car parks (town coordinates). */
  litLots: { x: number; y: number; w: number; d: number }[];
  toNE(x: number, y: number): { n: number; e: number };
  /** Index of the block (between streets k and k + 1) containing coordinate t along an axis. */
  blockAt(axis: number, t: number): number;
  built(kx: number, ky: number): boolean;
}

/** A parked car: its middle, bearing and body colour (sRGB hex). */
export interface Car {
  north: number;
  east: number;
  rot: number;
  color: number;
}
const CAR_COLORS = [0xd8d8d4, 0xb4b6b8, 0x6c7074, 0x2c2e32, 0x7a2422, 0x26405e, 0x8c9296, 0xe4e2da, 0x44504a];

/** Bays in the yards behind the shops: rows of them (town coordinates), 2.6 m x 5 m each, back to back. */
export function carParkRows(b: TownBlock): { x0: number; x1: number; y: number }[] {
  const rows: { x0: number; x1: number; y: number }[] = [];
  const x0 = b.x0 + 27, x1 = b.x1 - 27;
  if (x1 - x0 < 12) return rows;
  for (let y = b.y0 + 30; y < b.y1 - 28; y += 16) rows.push({ x0, x1, y });
  return rows;
}

/** Cars in the shops' yards, on the drives and along the kerbs, from a stream of their own. */
function parkedCars(blocks: TownBlock[], lots: TownLot[], usable: TownPlan['usable'], toNE: TownPlan['toNE'], angle: number): Car[] {
  const r = rng(seeded(6203));
  const cars: Car[] = [];
  const put = (x: number, y: number, along: boolean): void => {
    const color = choose(CAR_COLORS, r()), turn = (r() - 0.5) * 0.05;
    if (!usable(x, y)) return;
    const p = toNE(x, y);
    cars.push({ north: p.n, east: p.e, rot: angle + (along ? 0 : Math.PI / 2) + turn, color });
  };
  for (const b of blocks) {
    if (!b.shops) continue;
    const full = 0.35 + 0.5 * r();
    for (const row of carParkRows(b)) for (let x = row.x0 + 1.3; x < row.x1 - 1; x += 2.6) for (const s of [-1, 1]) if (r() < full) put(x, row.y + s * 2.6, false);
  }
  for (const { block: b, side, t, width } of lots) {
    // At the kerb, outside the carriageway, or up the drive beside the house (townGround.ts paints it there).
    const kerb = r() < 0.16, off = b.shops ? 4.6 : 4.4;
    const drive = !b.shops && r() < 0.45, deep = 8.5 + 3 * r(), u = t + driveOffset(t, width);
    const at = (a: number, across: number): [number, number] => (side < 2 ? [(b.x0 + b.x1) / 2 + a, side === 0 ? b.y0 + across : b.y1 - across] : [side === 2 ? b.x0 + across : b.x1 - across, (b.y0 + b.y1) / 2 + a]);
    if (kerb) put(...at(t + 3, off), side < 2);
    if (drive) put(...at(u, deep), side >= 2);
  }
  return cars;
}
/** Which side of its lot a house's drive runs, from the middle of the lot, m. */
export const driveOffset = (t: number, width: number): number => (Math.round(t * 7) % 2 ? -1 : 1) * (width / 2 - 1.7);

/** Lay the town out on its site; `r` is the stream it draws from (and leaves for what follows it). */
export function planTown(site: { north: number; east: number; radius: number }, heightAt: HeightFn, r: () => number): TownPlan {
  const { buildable } = groundTests(heightAt);
  const R = site.radius, block = BLOCK;
  const angle = r() * Math.PI;
  const ca = Math.cos(angle), sa = Math.sin(angle);
  const toNE = (x: number, y: number) => ({ n: site.north + x * ca - y * sa, e: site.east + x * sa + y * ca });
  const nK = Math.ceil(R / block);
  // Irregular town edge: the built-up radius varies with bearing (several harmonics), and blocks near it are
  // built up or not at random, so the edge is ragged rather than a circle or a rectangle of lights.
  const ph = [r() * 6.3, r() * 6.3, r() * 6.3, r() * 6.3];
  const edgeR = (x: number, y: number) => {
    const b = Math.atan2(y, x);
    return R * (0.64 + 0.13 * Math.sin(2 * b + ph[0]) + 0.1 * Math.sin(3 * b + ph[1]) + 0.06 * Math.sin(5 * b + ph[2]) + 0.04 * Math.sin(7 * b + ph[3]));
  };
  // Street grid: nominally 90 m, but each street is shifted by up to +-14 m (the town grew plot by plot); the
  // two k = 0 streets are the main streets through the centre.
  const shift = [0, 1].map(() => Array.from({ length: 2 * nK + 3 }, (_, i) => (i === nK + 1 ? 0 : (r() - 0.5) * 28)));
  const streetAt = (axis: number, k: number) => k * block + shift[axis][k + nK + 1];
  const blockAt = (axis: number, t: number) => {
    let k = -nK - 1;
    while (k < nK && streetAt(axis, k + 1) <= t) k++;
    return k;
  };
  // Which blocks are built up: inside the ragged edge, thinning out over its outer 30 %, with ribbon development
  // along the two main streets a little beyond it; a few inner blocks are parks or playing fields (left dark).
  const blocks: TownBlock[] = [];
  const byKey = new Map<number, TownBlock>();
  const bkey = (kx: number, ky: number) => (kx + 64) * 128 + ky + 64;
  for (let kx = -nK; kx < nK; kx++) {
    for (let ky = -nK; ky < nK; ky++) {
      const x0 = streetAt(0, kx), x1 = streetAt(0, kx + 1), y0 = streetAt(1, ky), y1 = streetAt(1, ky + 1);
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const dc = Math.hypot(cx, cy), f = dc / edgeR(cx, cy);
      const onMain = kx === -1 || kx === 0 || ky === -1 || ky === 0;
      let u: BlockUse = 0;
      if (f < 1) u = r() < 0.75 * smoothstep(0.7, 1, f) ? 0 : 1;
      else if (onMain && f < 1.35 && dc < 0.94 * R - 40) u = r() < 0.6 ? 1 : 0;
      if (u === 1 && dc > 200 && r() < 0.08) u = 2;
      const b: TownBlock = { kx, ky, x0, x1, y0, y1, use: u, shops: u === 1 && dc < CORE_RADIUS && onMain };
      blocks.push(b);
      byKey.set(bkey(kx, ky), b);
    }
  }
  const built = (kx: number, ky: number) => byKey.get(bkey(kx, ky))?.use === 1;
  const streets: TownStreet[] = [];
  for (let k = -nK; k <= nK; k++) {
    for (const axis of [0, 1] as const) {
      const c = streetAt(axis, k);
      // Streets run through the built-up blocks on either side; the main streets carry on beyond the town as lit
      // arterials for a few hundred metres.
      const main = k === 0;
      let lo = Infinity, hi = -Infinity;
      for (let j = -nK; j < nK; j++) {
        if (!(built(axis === 0 ? k - 1 : j, axis === 0 ? j : k - 1) || built(axis === 0 ? k : j, axis === 0 ? j : k))) continue;
        lo = Math.min(lo, streetAt(1 - axis, j) - 10);
        hi = Math.max(hi, streetAt(1 - axis, j + 1) + 10);
      }
      if (main) {
        const reach = (axis === 0 ? edgeR(c, 0) : edgeR(0, c)) + 260;
        lo = Math.min(lo, -reach);
        hi = Math.max(hi, reach);
      }
      if (!(hi - lo > 60)) continue;
      // Lighting by road class: brighter, closer-spaced lamps on the main and collector streets, dimmer and
      // sparser on residential streets (a few unlit, more so toward the edge of town); sodium on older streets,
      // 4000 K LED where re-lamped. Lamps stand only beside built-up blocks (and all along the main streets).
      const cls = main ? STREET_CLASSES.main : Math.abs(k) % 3 === 0 ? STREET_CLASSES.collector : STREET_CLASSES.residential;
      const outer = Math.min(1, Math.abs(c) / R);
      const lit = r() < cls.litShare * (1 - 0.6 * outer * outer * (cls === STREET_CLASSES.residential ? 1 : 0));
      const spacing = cls.spacing * (0.85 + 0.3 * r());
      const first = 6 + r() * (spacing - 6);
      const led = r() < cls.ledShare;
      const cd = cls.cd * (0.8 + 0.4 * r());
      streets.push({ axis, c, lo, hi, k, main, lit, spacing, first, led, cd });
    }
  }
  const usable = (x: number, y: number): boolean => {
    const p = toNE(x, y);
    return buildable(p.n, p.e) && !nearAirport(p.n, p.e, 150);
  };
  // Buildings on lots around each built-up block's perimeter; denser and larger toward the centre.
  const parts: Part[] = [];
  const lots: TownLot[] = [];
  const litLots: TownPlan['litLots'] = [];
  for (const b of blocks) {
    if (b.use !== 1) continue;
    const { x0, x1, y0, y1 } = b;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, bw = x1 - x0, bh = y1 - y0;
    const dc = Math.hypot(cx, cy);
    const er = Math.max(edgeR(cx, cy), dc);
    const core = dc < CORE_RADIUS;
    const taken = new Occupied();
    // A few core blocks are commercial: a floodlit car park in the middle of the block.
    if (core && r() < 0.35) {
      litLots.push({ x: cx, y: cy, w: bw - 34, d: bh - 34 });
      b.shops = true;
    }
    const lot = core ? 22 : 18;
    for (let side = 0; side < 4; side++) {
      const len = side < 2 ? bw : bh;
      for (let t = -len / 2 + 12; t <= len / 2 - 12; t += lot) {
        if (r() > (core ? 0.95 : 0.9 - (dc / er) * 0.5)) continue;
        const inset = core ? 13 : 12;
        const out = side === 0 || side === 2 ? -1 : 1;
        const lx = side < 2 ? t : out * (bw / 2 - inset);
        const ly = side < 2 ? out * (bh / 2 - inset) : t;
        const p = toNE(cx + lx, cy + ly);
        if (!buildable(p.n, p.e) || nearAirport(p.n, p.e, 150)) continue;
        const facing = angle + (side < 2 ? 0 : Math.PI / 2);
        // The lot's draws, spent whether or not the building fits (see the top of the file).
        const uw = r(), ud = r(), uh = r();
        r();
        if (!core) {
          r();
          r();
        }
        const look = lookOf(p.n, p.e);
        // Set back by different amounts, a little to one side; the corner lots of two streets are one.
        const setback = b.shops ? 0 : 4 * look(), aside = b.shops ? 0 : (look() - 0.5) * 3;
        const w = b.shops ? 16 + uw * 6 : 9.5 + uw * 5, d = b.shops ? 12 + ud * 6 : 7.5 + ud * 2.5;
        const q = toNE(
          cx + (side < 2 ? lx + aside : lx - out * setback),
          cy + (side < 2 ? ly - out * setback : ly + aside),
        );
        const hr = halfDiagonal(w, d) * 0.86;
        if (!taken.free(q.n, q.e, hr)) continue;
        taken.add(q.n, q.e, hr);
        lots.push({ block: b, side, t, width: lot });
        // The garden lies toward the block's middle: +90 deg from `facing` is +y for sides 0 and 1, -x for 2 and 3.
        const back = side < 2 ? -out : out;
        if (b.shops) parts.push(...shopParts(q.n, q.e, facing, w, d));
        else parts.push(...houseParts(q.n, q.e, facing, back, w, d, uh < 0.22, taken));
      }
    }
  }
  return { north: site.north, east: site.east, angle, radius: R, blocks, streets, usable, lots, parts, litLots, cars: parkedCars(blocks, lots, usable, toNE, angle), toNE, blockAt, built };
}

// ------------------------------------------------------------------------------------------- villages

export interface VillagePlan {
  parts: Part[];
  /** Lamps along the regional roads through the middle. */
  lamps: { n: number; e: number }[];
  /** Side lanes square to the road, each from the road's edge to its turning head (null: no room for the lane). */
  lanes: { a: number; len: number; head: { n: number; e: number } | null }[];
  /** The crossroads. */
  junction: { n: number; e: number };
}

/**
 * Lay out one village (terrain/roads.ts villageSites): houses facing the regional roads that meet at it, a core of
 * larger buildings (hall, store, pub, garage) and a church round the crossroads, two side lanes with houses along
 * them. The lanes leave the main road square from one point, as a crossroads, and each ends in a cul-de-sac: a round
 * turning head just past its last houses, with more houses facing it. Each village draws from its own random stream.
 */
export function planVillage(v: { north: number; east: number; radius: number }, vi: number, heightAt: HeightFn): VillagePlan {
  const { clearOfWaterAndBed, buildable } = groundTests(heightAt);
  const parts: Part[] = [];
  const lamps: { n: number; e: number }[] = [];
  const reach = v.radius + 60;
  const nearRoads = regionalRoads().filter((l) => {
    let n0 = Infinity, n1 = -Infinity, e0 = Infinity, e1 = -Infinity;
    for (let i = 0; i < l.north.length; i++) {
      n0 = Math.min(n0, l.north[i]); n1 = Math.max(n1, l.north[i]);
      e0 = Math.min(e0, l.east[i]); e1 = Math.max(e1, l.east[i]);
    }
    return v.north > n0 - reach && v.north < n1 + reach && v.east > e0 - reach && v.east < e1 + reach;
  });
  const vr = rng(seeded(9100 + vi));
  const R = v.radius;
  const ph = vr() * 6.3;
  const edge = (b: number) => R * (0.8 + 0.12 * Math.sin(2 * b + ph) + 0.08 * Math.sin(3 * b + 2 * ph));
  // The crossroads: the point of the regional roads nearest the centre, and the road's bearing there.
  let jn = v.north, je = v.east, b0 = 0, best = Infinity;
  for (const l of nearRoads) {
    for (let i = 0; i + 1 < l.north.length; i++) {
      const dn = l.north[i + 1] - l.north[i], de = l.east[i + 1] - l.east[i];
      const l2 = dn * dn + de * de;
      if (l2 < 1e-6) continue;
      const t = Math.max(0, Math.min(1, ((v.north - l.north[i]) * dn + (v.east - l.east[i]) * de) / l2));
      const n = l.north[i] + dn * t, e = l.east[i] + de * t;
      const d = Math.hypot(n - v.north, e - v.east);
      if (d < best) { best = d; jn = n; je = e; b0 = Math.atan2(de, dn); }
    }
  }
  // The lanes, square to the road from the crossroads: their centre lines (from the road's edge) and turning heads.
  const lanes: VillagePlan['lanes'] = [];
  const laneSegs: [number, number, number, number][] = [];
  const villageHeads: { n: number; e: number }[] = [];
  for (const side of [-1, 1]) {
    const a = b0 + side * Math.PI / 2 + (vr() - 0.5) * 0.1;
    const ca = Math.cos(a), sa = Math.sin(a);
    // As far as it can go (up to 100-160 m) before it would meet another road, water or a steep bank.
    const want = 100 + vr() * 60;
    let len = 3;
    while (len < want) {
      const n = jn + ca * (len + 4), e = je + sa * (len + 4);
      if (len > 40 && onRoadVerge(n, e, 10)) break;
      if (!buildable(n, e) || nearAirport(n, e, 150)) break;
      len += 4;
    }
    // The houses decide where the lane stops: its carriageway ends a little past the last pair, in the head.
    len -= HEAD_RADIUS + 14;
    if (len < 50) { lanes.push({ a, len: 0, head: null }); continue; }
    const head = { n: jn + ca * (len + 10), e: je + sa * (len + 10) };
    lanes.push({ a, len: len + 10, head });
    laneSegs.push([jn, je, head.n, head.e]);
    villageHeads.push(head);
  }
  const laneClear = (n: number, e: number, clear: number) =>
    laneSegs.every(([an, ae, bn, be]) => segmentDistance(n, e, an, ae, bn, be) >= clear) &&
    villageHeads.every((h) => Math.hypot(n - h.n, e - h.e) >= HEAD_RADIUS + clear - 3);
  const lotFree = (n: number, e: number, clear = 11) => buildable(n, e) && !nearAirport(n, e, 150) && !onRoadVerge(n, e, 3) && laneClear(n, e, clear);
  const taken = new Occupied();
  /** `back`: as houseParts. */
  const house = (n: number, e: number, rot: number, back: number, core: boolean) => {
    // Six draws whichever it is (the village's stream decides which lots are taken).
    const uw = vr(), ud = vr(), uh = vr();
    vr();
    vr();
    vr();
    const w = core ? 14 + uw * 7 : 9.5 + uw * 4, d = core ? 10 + ud * 4 : 7.5 + ud * 2.5;
    if (!taken.free(n, e, halfDiagonal(w, d) + 1)) return;
    taken.add(n, e, halfDiagonal(w, d));
    if (core) parts.push(...shopParts(n, e, rot, w, d));
    else parts.push(...houseParts(n, e, rot, back, w, d, uh < 0.2, taken));
  };
  // Houses along the regional roads, both sides, thinning toward the edge.
  for (const l of nearRoads) {
    let step = 24 + vr() * 8;
    for (let i = 0; i + 1 < l.north.length; i++) {
      const dn = l.north[i + 1] - l.north[i], de = l.east[i + 1] - l.east[i];
      const len = Math.hypot(dn, de);
      if (len < 1e-3) continue;
      for (let t = 0; t < len; t += 4) {
        const n = l.north[i] + (dn * t) / len, e = l.east[i] + (de * t) / len;
        const dc = Math.hypot(n - v.north, e - v.east);
        if (dc > R + 30) continue;
        step -= 4;
        if (step > 0) continue;
        step = 24 + vr() * 8;
        const b = Math.atan2(de, dn);
        const core = dc < R * 0.35;
        for (const side of [-1, 1]) {
          if (vr() > (core ? 0.95 : 0.95 - 0.4 * (dc / R))) continue;
          if (dc > edge(Math.atan2(e - v.east, n - v.north))) continue;
          const off = core ? 18 : 15 + vr() * 4;
          const hn = n + Math.cos(b + side * Math.PI / 2) * off, he = e + Math.sin(b + side * Math.PI / 2) * off;
          if (lotFree(hn, he, core ? 13 : 11)) house(hn, he, b, side, core);
        }
        // Street lights through the middle of the village, on one side (not in a lane's mouth or riverbed).
        const ln = n + Math.cos(b + Math.PI / 2) * 6, le = e + Math.sin(b + Math.PI / 2) * 6;
        if (dc < R * 0.6 && laneClear(ln, le, 6) && clearOfWaterAndBed(ln, le, 0.5, 8)) lamps.push({ n: ln, e: le });
      }
    }
  }
  // The church: set back on its own plot near the crossroads, gable to the road, with a tall steep roof, clear of
  // the lanes.
  for (let k = 0; k < 12; k++) {
    const a = b0 + (k % 2 ? 1 : -1) * Math.PI / 2 + (vr() - 0.5) * 1.6;
    const dc = 45 + vr() * 40;
    const n = v.north + Math.cos(a) * dc, e = v.east + Math.sin(a) * dc;
    if (!lotFree(n, e, 18)) continue;
    if (!taken.free(n, e, 13)) continue;
    taken.add(n, e, 11.5);
    parts.push({ north: n, east: e, rot: b0 + Math.PI / 2, w: 20, d: 10, h: 5.5, color: 0xc9c4b8, roof: { h: 5.5, color: 0x4c4f54, shape: 'gable' }, windows: true });
    break;
  }
  // Houses along both sides of the lanes and round their heads.
  for (const { a, len, head } of lanes) {
    if (!head) continue;
    const ca = Math.cos(a), sa = Math.sin(a);
    const onLane = (n: number, e: number) => buildable(n, e) && !nearAirport(n, e, 150) && !onRoadVerge(n, e, 3);
    for (let t = 26; t < len - 14; t += 26 + vr() * 6) {
      const n = jn + ca * t, e = je + sa * t;
      for (const s2 of [-1, 1]) {
        if (vr() < 0.15) continue;
        const hn = n + Math.cos(a + s2 * Math.PI / 2) * 14, he = e + Math.sin(a + s2 * Math.PI / 2) * 14;
        if (onLane(hn, he)) house(hn, he, a, s2, false);
      }
    }
    // Round the head: three houses facing it, across its far side.
    for (const k of [-1, 0, 1]) {
      const g = a + k * 1.05;
      const hn = head.n + Math.cos(g) * (HEAD_RADIUS + 13), he = head.e + Math.sin(g) * (HEAD_RADIUS + 13);
      if (onLane(hn, he)) house(hn, he, g + Math.PI / 2, -1, false);
    }
  }
  return { parts, lamps, lanes, junction: { n: jn, e: je } };
}

/** Distance from (n, e) to the segment a-b, m. */
export function segmentDistance(n: number, e: number, an: number, ae: number, bn: number, be: number): number {
  const dn = bn - an, de = be - ae, l2 = dn * dn + de * de;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((n - an) * dn + (e - ae) * de) / l2)) : 0;
  return Math.hypot(n - an - dn * t, e - ae - de * t);
}

// ------------------------------------------------------------------------- this thread's settlements

/** The random stream the town and then the farmsteads draw from. */
export const townStream = (): (() => number) => rng(seeded(4242));

let townCache: { key: string; plan: TownPlan | null } | null = null;
/** The town on this thread's terrain and town site (townMask.ts), kept until any of them changes. */
export function currentTownPlan(): TownPlan | null {
  const s = townSite();
  const key = `${era().id}|${worldSeed()}|${s ? `${s.north},${s.east},${s.radius}` : ''}`;
  if (townCache?.key !== key) townCache = { key, plan: s ? planTown(s, terrainHeight, townStream()) : null };
  return townCache.plan;
}

let villageCache: { key: string; plans: Map<number, VillagePlan> } | null = null;
export function currentVillagePlan(vi: number): VillagePlan {
  const key = `${era().id}|${worldSeed()}`;
  if (villageCache?.key !== key) villageCache = { key, plans: new Map() };
  let p = villageCache.plans.get(vi);
  if (!p) villageCache.plans.set(vi, (p = planVillage(villageSites()[vi], vi, terrainHeight)));
  return p;
}
