// The shared layout of the town and villages: buildings, garden trees, cars and painted lots agree with each other.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentTownPlan, currentVillagePlan, nearAirport, type Part } from '../../src/world/airport/townPlan';
import { findTownSite } from '../../src/world/airport/valley';
import { terrainHeight } from '../../src/world/terrain/heightfield';
import { onRoadVerge, villageSites } from '../../src/world/terrain/roads';
import { paintTown } from '../../src/world/terrain/townGround';
import { setTownSite, townSite, type TownSite } from '../../src/world/terrain/townMask';
import { settlementTrees } from '../../src/world/terrain/vegetation/settlementTrees';

const inside = (p: Part, n: number, e: number, margin: number): boolean => {
  const c = Math.cos(p.rot), s = Math.sin(p.rot), dn = n - p.north, de = e - p.east;
  return Math.abs(dn * c + de * s) < p.w / 2 + margin && Math.abs(-dn * s + de * c) < p.d / 2 + margin;
};

describe('the settlements’ shared layout', () => {
  let before: TownSite | null;
  beforeAll(() => {
    before = townSite();
    setTownSite(findTownSite(terrainHeight));
  });
  afterAll(() => setTownSite(before));

  it('plants the town’s gardens clear of buildings, streets, cars and the approach', () => {
    const plan = currentTownPlan()!;
    const trees = settlementTrees(plan.east - 1500, plan.north - 1500, 3000);
    expect(trees.length).toBeGreaterThan(1000);
    const ca = Math.cos(plan.angle), sa = Math.sin(plan.angle);
    let bad = 0;
    for (const t of trees) {
      if (plan.parts.some((p) => inside(p, t.north, t.east, 0.5))) bad++;
      const dn = t.north - plan.north, de = t.east - plan.east;
      const x = dn * ca + de * sa, y = -dn * sa + de * ca;
      if (plan.streets.some((s) => Math.abs((s.axis === 0 ? x : y) - s.c) < 4.6 && (s.axis === 0 ? y : x) > s.lo && (s.axis === 0 ? y : x) < s.hi)) bad++;
      if (plan.cars.some((c) => Math.hypot(c.north - t.north, c.east - t.east) < 2)) bad++;
      if (nearAirport(t.north, t.east, 100)) bad++;
    }
    expect(bad).toBe(0);
  });

  it('plants the villages clear of buildings, roads and lanes', () => {
    villageSites().forEach((v, vi) => {
      const plan = currentVillagePlan(vi);
      const trees = settlementTrees(v.east - 300, v.north - 300, 600);
      expect(trees.length).toBeGreaterThan(20);
      for (const t of trees) {
        expect(plan.parts.some((p) => inside(p, t.north, t.east, 0.5))).toBe(false);
        expect(onRoadVerge(t.north, t.east, 0.5)).toBe(false);
      }
    });
  });

  it('hands each tree to exactly one cell, whatever the order the cells are asked for', () => {
    const plan = currentTownPlan()!;
    const S = 256, e0 = Math.floor((plan.east - 1280) / S), n0 = Math.floor((plan.north - 1280) / S);
    let sum = 0;
    for (let j = 10; j >= 0; j--) for (let i = 0; i <= 10; i++) sum += settlementTrees((e0 + i) * S, (n0 + j) * S, S).length;
    expect(sum).toBe(settlementTrees(e0 * S, n0 * S, 11 * S).length);
  });

  it('paints only blocks with houses or a park, never under the approach', () => {
    const plan = currentTownPlan()!;
    const size = 512, data = paintTown(plan, size), half = plan.radius + 60;
    let painted = 0, wrong = 0;
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      if (data[(j * size + i) * 4 + 3] < 250) continue;
      painted++;
      const x = ((i + 0.5) / size) * 2 * half - half, y = ((j + 0.5) / size) * 2 * half - half;
      const p = plan.toNE(x, y);
      // A painted piece (up to 12 m) is judged at its middle: allow for its half size.
      if ([[8, 0], [-8, 0], [0, 8], [0, -8]].every(([n, e]) => nearAirport(p.n + n, p.e + e, 135))) wrong++;
      if (!plan.blocks.some((b) => b.use !== 0 && x > b.x0 - 2 && x < b.x1 + 2 && y > b.y0 - 2 && y < b.y1 + 2)) wrong++;
    }
    expect(painted / (size * size)).toBeGreaterThan(0.1);
    expect(wrong).toBe(0);
  });
});
