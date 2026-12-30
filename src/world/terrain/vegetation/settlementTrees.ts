// The trees and garden shrubs of the valley town and the villages, from their layout (airport/townPlan.ts): back
// gardens, street trees between the lots, parks ringed with big trees, and scattered trees and scrub over the paddocks
// round the edge, so the settlement ends in gardens and rough corners rather than on bare grass.
//
// Worked out once per thread and world, then handed out by tree cell. Pure (runs in the workers).

import { currentTownPlan, currentVillagePlan, groundTests, nearAirport, segmentDistance, HEAD_RADIUS, type Part, type TownPlan } from '../../airport/townPlan';
import { rng } from '../../airport/noise';
import { era } from '../../era/eraState';
import { seeded, worldSeed } from '../../worldSeed';
import { terrainHeight } from '../heightfield';
import { onRoadVerge, villageSites } from '../roads';
import { TOWN_WOOD_MARGIN, townSite, VILLAGE_WOOD_MARGIN } from '../townMask';

export interface SettlementTree {
  north: number;
  east: number;
  height: number;
  /** Turn about its trunk, rad. */
  turn: number;
  /** placement.ts SPECIES. */
  species: number;
  /** 0..1: which trees the far picture thins out first. */
  rank: number;
}

// placement.ts SPECIES (which imports this file).
const PINE = 1, OAK = 2, BIRCH = 3, POPLAR = 4, MACROCARPA = 5, WILLOW = 6, EUCALYPT = 7;
/** Crown radius as a share of the height, about (columnar poplars and birches less). */
const CROWN = 0.32;

/** Distance from a point to a building part's walls, m (0 inside). */
function partDistance(p: Part, n: number, e: number): number {
  const c = Math.cos(p.rot), s = Math.sin(p.rot);
  const dn = n - p.north, de = e - p.east;
  const x = Math.abs(dn * c + de * s) - p.w / 2, y = Math.abs(-dn * s + de * c) - p.d / 2;
  return Math.hypot(Math.max(x, 0), Math.max(y, 0));
}

type Kind = 'shrub' | 'garden' | 'large' | 'street' | 'paddock';

/** Species and height, m. */
function pickTree(kind: Kind, r: () => number): { species: number; height: number } {
  const u = r(), v = r();
  if (kind === 'shrub') return { species: u < 0.6 ? OAK : u < 0.8 ? WILLOW : BIRCH, height: 2.2 + 2.2 * v };
  if (kind === 'street') return { species: u < 0.6 ? OAK : BIRCH, height: 5 + 3 * v };
  if (kind === 'garden') return { species: u < 0.5 ? OAK : u < 0.85 ? BIRCH : MACROCARPA, height: 4.5 + 4.5 * v };
  if (kind === 'large') return { species: u < 0.45 ? OAK : u < 0.6 ? BIRCH : u < 0.72 ? POPLAR : u < 0.82 ? PINE : u < 0.92 ? MACROCARPA : EUCALYPT, height: 10 + 7 * v };
  return { species: u < 0.4 ? OAK : u < 0.55 ? BIRCH : u < 0.75 ? MACROCARPA : u < 0.88 ? WILLOW : EUCALYPT, height: v < 0.5 ? 2.5 + 4 * v : 5 + 10 * (v - 0.5) * 2 };
}

/** Collects trees that stand clear of the buildings, each other's trunks and whatever `clear` keeps free. */
function planter(parts: Part[], r: () => number, clear: (n: number, e: number, crown: number) => boolean) {
  const { buildable } = groundTests(terrainHeight);
  const GRID = 32;
  const near = new Map<string, Part[]>();
  for (const p of parts) {
    const i0 = Math.floor(p.east / GRID), j0 = Math.floor(p.north / GRID);
    for (let j = j0 - 1; j <= j0 + 1; j++) for (let i = i0 - 1; i <= i0 + 1; i++) {
      const k = `${i},${j}`;
      const l = near.get(k);
      if (l) l.push(p);
      else near.set(k, [p]);
    }
  }
  const trees: SettlementTree[] = [];
  const grid = new Map<string, SettlementTree[]>();
  const add = (north: number, east: number, kind: Kind): void => {
    const { species, height } = pickTree(kind, r);
    const turn = r() * Math.PI * 2, rank = r();
    const crown = height * CROWN;
    if (!clear(north, east, crown)) return;
    const gi = Math.floor(east / GRID), gj = Math.floor(north / GRID);
    for (const p of near.get(`${gi},${gj}`) ?? []) if (partDistance(p, north, east) < 0.75 * crown + 0.6) return;
    for (let j = gj - 1; j <= gj + 1; j++) for (let i = gi - 1; i <= gi + 1; i++)
      for (const t of grid.get(`${i},${j}`) ?? []) if (Math.hypot(t.north - north, t.east - east) < 0.6 * (crown + t.height * CROWN)) return;
    if (!buildable(north, east) || nearAirport(north, east, 100) || onRoadVerge(north, east, 0.8 * crown + 1)) return;
    const t = { north, east, height, turn, species, rank };
    trees.push(t);
    const k = `${gi},${gj}`;
    const l = grid.get(k);
    if (l) l.push(t);
    else grid.set(k, [t]);
  };
  return { trees, add };
}

function townTrees(plan: TownPlan): SettlementTree[] {
  const r = rng(seeded(5171));
  const ca = Math.cos(plan.angle), sa = Math.sin(plan.angle);
  const local = (n: number, e: number): [number, number] => {
    const dn = n - plan.north, de = e - plan.east;
    return [dn * ca + de * sa, -dn * sa + de * ca];
  };
  const cars = plan.cars.map((c) => local(c.north, c.east));
  // Within the town's woodland margin (career/sites.ts and the woods count on nothing of the town's beyond it),
  // clear of the carriageways (half width 3.5 m) and of the lamp posts at 4.5 m.
  const clear = (n: number, e: number, crown: number): boolean => {
    const [x, y] = local(n, e);
    if (Math.hypot(x, y) > plan.radius + TOWN_WOOD_MARGIN) return false;
    const free = 4.7 + 0.35 * crown;
    for (const s of plan.streets) {
      const across = s.axis === 0 ? x : y, along = s.axis === 0 ? y : x;
      if (Math.abs(across - s.c) < free && along > s.lo - 6 && along < s.hi + 6) return false;
    }
    return cars.every((c) => Math.abs(x - c[0]) + Math.abs(y - c[1]) > 3.5 + 0.35 * crown);
  };
  const { trees, add } = planter(plan.parts, r, clear);
  const put = (x: number, y: number, kind: Kind): void => {
    const p = plan.toNE(x, y);
    add(p.n, p.e, kind);
  };
  for (const b of plan.blocks) {
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    const any = (m: number): [number, number] => [b.x0 + m + r() * (bw - 2 * m), b.y0 + m + r() * (bh - 2 * m)];
    if (b.use === 1 && b.shops) {
      for (let i = 0; i < 9; i++) put(...any(7), i < 3 ? 'garden' : 'shrub');
    } else if (b.use === 1) {
      const area = (bw * bh) / 8100;
      for (let i = 0; i < 6 * area; i++) put(...any(16), 'large');
      for (let i = 0; i < 26 * area; i++) put(...any(8), 'garden');
      for (let i = 0; i < 34 * area; i++) put(...any(7), 'shrub');
    } else if (b.use === 2) {
      // A park or playing field: big trees round it, open grass in the middle.
      for (let i = 0; i < 26; i++) {
        const t = r(), m = 8 + 5 * r(), k = Math.floor(r() * 4);
        put(k < 2 ? b.x0 + m + t * (bw - 2 * m) : k === 2 ? b.x0 + m : b.x1 - m, k < 2 ? (k === 0 ? b.y0 + m : b.y1 - m) : b.y0 + m + t * (bh - 2 * m), 'large');
      }
    } else {
      // Paddocks between and beyond the built-up blocks: more in them the closer they lie to houses.
      const beside = [[-1, 0], [1, 0], [0, -1], [0, 1]].filter(([i, j]) => plan.built(b.kx + i, b.ky + j)).length;
      const n = beside > 0 ? 5 + 3 * beside : r() < 0.5 ? 2 : 0;
      // Mostly along one side, as a hedge line gone to trees.
      const line = r() < 0.6, side = r() < 0.5;
      for (let i = 0; i < n; i++) {
        if (line && i > 1) put(side ? b.x0 + 9 + 2 * r() : b.x0 + r() * bw, side ? b.y0 + r() * bh : b.y0 + 9 + 2 * r(), 'paddock');
        else put(...any(8), 'paddock');
      }
    }
  }
  // Street trees between the lots, on some of the streets.
  for (const l of plan.lots) {
    if (r() > (l.block.shops ? 0.3 : 0.35)) continue;
    const { x0, x1, y0, y1 } = l.block;
    const t = l.t + l.width / 2, m = 6.2;
    if (l.side < 2) put((x0 + x1) / 2 + t, l.side === 0 ? y0 + m : y1 - m, 'street');
    else put(l.side === 2 ? x0 + m : x1 - m, (y0 + y1) / 2 + t, 'street');
  }
  return trees;
}

function villageTrees(vi: number): SettlementTree[] {
  const v = villageSites()[vi];
  const plan = currentVillagePlan(vi);
  const r = rng(seeded(7300 + vi));
  const { n: jn, e: je } = plan.junction;
  const clear = (n: number, e: number, crown: number): boolean =>
    Math.hypot(n - v.north, e - v.east) < v.radius + VILLAGE_WOOD_MARGIN &&
    plan.lamps.every((l) => Math.hypot(n - l.n, e - l.e) > 1.5 + 0.35 * crown) &&
    plan.lanes.every(({ head }) => !head || (segmentDistance(n, e, jn, je, head.n, head.e) > 4.7 + 0.35 * crown && Math.hypot(n - head.n, e - head.e) > HEAD_RADIUS + 1 + 0.35 * crown));
  const { trees, add } = planter(plan.parts, r, clear);
  // Round every house, and a few loose ones over the green and the paddocks behind.
  for (const p of plan.parts) {
    if (!p.windows) continue;
    for (let i = 0; i < 7; i++) {
      const a = r() * Math.PI * 2, d = 7 + r() * 17;
      add(p.north + Math.cos(a) * d, p.east + Math.sin(a) * d, i === 0 ? 'large' : i < 4 ? 'garden' : 'shrub');
    }
  }
  for (let i = 0; i < 34; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * (v.radius + VILLAGE_WOOD_MARGIN);
    add(v.north + Math.cos(a) * d, v.east + Math.sin(a) * d, 'paddock');
  }
  return trees;
}

let cache: { key: string; town: SettlementTree[] | null; villages: Map<number, SettlementTree[]> } | null = null;

/** The settlements' trees standing in the square cell from (e0, n0). */
export function settlementTrees(e0: number, n0: number, size: number): SettlementTree[] {
  const site = townSite();
  const reaches = (c: { north: number; east: number }, r: number): boolean =>
    Math.hypot(c.north - Math.min(Math.max(c.north, n0), n0 + size), c.east - Math.min(Math.max(c.east, e0), e0 + size)) < r;
  const key = `${era().id}|${worldSeed()}|${site ? `${site.north},${site.east},${site.radius}` : ''}`;
  if (cache?.key !== key) cache = { key, town: null, villages: new Map() };
  const out: SettlementTree[] = [];
  const take = (list: SettlementTree[]): void => {
    for (const t of list) if (t.east >= e0 && t.east < e0 + size && t.north >= n0 && t.north < n0 + size) out.push(t);
  };
  if (site && reaches(site, site.radius + TOWN_WOOD_MARGIN)) {
    const plan = currentTownPlan();
    if (plan) take((cache.town ??= townTrees(plan)));
  }
  villageSites().forEach((v, vi) => {
    if (!reaches(v, v.radius + 60)) return;
    let l = cache!.villages.get(vi);
    if (!l) cache!.villages.set(vi, (l = villageTrees(vi)));
    take(l);
  });
  return out;
}
