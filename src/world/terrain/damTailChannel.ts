// The concreted tail channel at the foot of a hydro dam: the spillway chute and the powerhouse's draft tubes drop into
// deep water held between concrete walls, and the river begins where that water leaves the channel over its end sill.
//
// One rule from the site, no ground carved: the channel follows the dammed river's own course from the wall for
// LENGTH of it, as wide as that river's bed there (never narrower than the spillway), so its walls stand on the bed's
// edges and its water covers the bed and its bars. The water stands above the highest ground of that bed (so it is
// deep over all of it), at most MAX_HEAD over the river's own level; it falls back to the river over the end sill.
// The river's ribbon is not drawn inside it (inDamTailChannel: water.ts), the dam's concrete adds the walls and the
// sill (airport/infrastructure.ts), the water and the sill's overflow are water.ts createDamTailChannelGeometries.

import { worldSeed } from '../worldSeed';
import { damWallCenterU, type HydroDamSite } from '../airport/hydroDamPlan';
import { hydrology, terrainHeight } from './heightfield';

/** The water stands at least this far over the river's own level in the channel, and at most MAX_HEAD, m. */
const MIN_HEAD = 0.5;
const MAX_HEAD = 3;
/** The channel runs at least this many of its own widths beyond the dam's toe. */
const LENGTH_WIDTHS = 1.8;
/** The walls' tops over the water, their thickness, and how far they go down under it, m. */
export const TAIL_WALL_FREEBOARD = 1.7;
export const TAIL_WALL_THICKNESS = 1.6;
export const TAIL_WALL_DEPTH = 9;
/** The water's depth as drawn (deep: opaque), m. */
export const TAIL_WATER_DEPTH = 30;

export interface DamTailChannel {
  damId: string;
  /** Centreline from under the wall to the end sill, NED m, and the length run to each point. */
  north: Float64Array;
  east: Float64Array;
  s: Float64Array;
  /** Half the clear width between the walls, m. */
  halfWidth: number;
  /** The water in the channel and the river's water at its outlet, m MSL. */
  level: number;
  outletLevel: number;
}

/** Downstream distance of the dam's toe from its axis, m (the wall's batter: infrastructure.ts, water.ts). */
export function damToeU(dam: HydroDamSite): number {
  const crestHalfT = dam.kind === 'arch' ? 3.5 : 4.5;
  return dam.kind === 'arch' ? damWallCenterU(dam.leftSpan, dam.rightSpan, dam.archSagitta, 0) + crestHalfT + 0.24 * dam.wallHeight + 6 : crestHalfT + 0.68 * dam.wallHeight + 4;
}

function plan(dam: HydroDamSite): DamTailChannel {
  const dn = Math.cos(dam.heading), de = Math.sin(dam.heading);
  // Long enough to read as a channel: the toe, then about the wall's height again, and at least LENGTH_WIDTHS of its
  // own width beyond the toe (the width is the river's, known only once its course is walked: `reach` grows with it).
  let length = Math.min(260, Math.max(140, damToeU(dam) + dam.wallHeight + 30));
  const river = hydrology.rivers?.[dam.riverId];
  const pn: number[] = [dam.north + 2 * dn], pe: number[] = [dam.east + 2 * de];
  let half = dam.spillHalfWidth + 5;
  let riverTop = dam.tailwaterElevation, outlet = dam.tailwaterElevation;
  let run = 0;
  if (river && river.north.length > 2) {
    // The river's sample by the dam, and which way along its arrays is downstream of the wall.
    let k0 = 0, best = Infinity;
    for (let k = 0; k < river.north.length; k++) {
      const d = (river.north[k] - dam.north) ** 2 + (river.east[k] - dam.east) ** 2;
      if (d < best) { best = d; k0 = k; }
    }
    const kn = Math.min(river.north.length - 1, k0 + 1), kp = Math.max(0, k0 - 1);
    const step = (river.north[kn] - river.north[kp]) * dn + (river.east[kn] - river.east[kp]) * de >= 0 ? 1 : -1;
    riverTop = -Infinity;
    for (let k = k0; k >= 0 && k < river.north.length && run < length; k += step) {
      const u = (river.north[k] - dam.north) * dn + (river.east[k] - dam.east) * de;
      if (u < 8) continue;
      const last = pn.length - 1;
      const d = Math.hypot(river.north[k] - pn[last], river.east[k] - pe[last]);
      if (d < 4) continue;
      // (Whole samples: the channel ends on one of the river's own points, where its ribbon then begins.)
      pn.push(river.north[k]);
      pe.push(river.east[k]);
      run += d;
      half = Math.max(half, Math.max(river.halfWidth[k], river.bedL?.[k] ?? 0, river.bedR?.[k] ?? 0) + 1.5);
      length = Math.max(length, Math.min(340, damToeU(dam) + LENGTH_WIDTHS * 2 * Math.min(60, half)));
      riverTop = Math.max(riverTop, river.level[k]);
      outlet = river.level[k];
    }
    if (!(riverTop > -Infinity)) riverTop = outlet = dam.tailwaterElevation;
  }
  if (pn.length < 2) {
    pn.push(dam.north + length * dn);
    pe.push(dam.east + length * de);
  }
  half = Math.min(60, half);
  const s = new Float64Array(pn.length);
  for (let i = 1; i < pn.length; i++) s[i] = s[i - 1] + Math.hypot(pn[i] - pn[i - 1], pe[i] - pe[i - 1]);
  // The bed's ground between the walls, downstream of the dam's own toe: the water stands over nearly all of it.
  const ground: number[] = [];
  const toe = damToeU(dam);
  for (let i = 0; i < pn.length - 1; i++) {
    const an = pn[i + 1] - pn[i], ae = pe[i + 1] - pe[i];
    const len = Math.hypot(an, ae) || 1;
    for (let a = 0; a < len; a += 6) {
      const cn = pn[i] + (an * a) / len, ce = pe[i] + (ae * a) / len;
      if ((cn - dam.north) * dn + (ce - dam.east) * de < toe) continue;
      for (let v = -half + 1; v <= half - 1; v += 5) ground.push(terrainHeight(cn - (ae / len) * v, ce + (an / len) * v));
    }
  }
  ground.sort((a, b) => a - b);
  const high = ground.length ? ground[Math.min(ground.length - 1, Math.floor(ground.length * 0.97))] : riverTop;
  const level = Math.min(riverTop + MAX_HEAD, Math.max(riverTop + MIN_HEAD, high + 0.3));
  return { damId: dam.id, north: Float64Array.from(pn), east: Float64Array.from(pe), s, halfWidth: half, level, outletLevel: Math.min(outlet, level - 0.1) };
}

let cacheSeed = -1;
const cache = new Map<string, DamTailChannel>();

/** The tail channel of `dam` in the current world (worked out once per world and dam). */
export function damTailChannelFor(dam: HydroDamSite): DamTailChannel {
  if (cacheSeed !== worldSeed()) {
    cache.clear();
    cacheSeed = worldSeed();
  }
  const key = `${dam.id}:${dam.north.toFixed(1)},${dam.east.toFixed(1)}`;
  let c = cache.get(key);
  if (!c) cache.set(key, (c = plan(dam)));
  return c;
}

let active: DamTailChannel[] = [];
/** The world's dams, before its river ribbons are built (TerrainSystem.init): their channels cut the ribbons. */
export function setDamTailChannels(dams: readonly HydroDamSite[]): void {
  active = dams.map(damTailChannelFor);
}

/** How far along channel `c` and how far off its centreline (signed, + right of the flow) a point lies; null beyond its ends. */
export function tailChannelCoords(c: DamTailChannel, north: number, east: number): { s: number; v: number } | null {
  let best: { s: number; v: number } | null = null;
  for (let i = 0; i < c.north.length - 1; i++) {
    const an = c.north[i + 1] - c.north[i], ae = c.east[i + 1] - c.east[i];
    const len2 = an * an + ae * ae;
    if (len2 === 0) continue;
    const t = ((north - c.north[i]) * an + (east - c.east[i]) * ae) / len2;
    if (t < 0 || t > 1) continue;
    const len = Math.sqrt(len2);
    const v = ((east - c.east[i]) * an - (north - c.north[i]) * ae) / len;
    if (!best || Math.abs(v) < Math.abs(best.v)) best = { s: c.s[i] + t * len, v };
  }
  return best;
}

/** Whether a point lies in a dam's tail channel (between its walls, from the wall to the end sill). */
export function inDamTailChannel(north: number, east: number): boolean {
  for (const c of active) {
    const far = c.s[c.s.length - 1] + c.halfWidth + 10;
    if ((north - c.north[0]) ** 2 + (east - c.east[0]) ** 2 > far * far) continue;
    const p = tailChannelCoords(c, north, east);
    // (Short of the end sill itself: the river's point there is the first of its ribbon.)
    if (p && p.s < c.s[c.s.length - 1] - 0.5 && Math.abs(p.v) <= c.halfWidth + 0.5) return true;
  }
  return false;
}
