// The close-up tiers (sculpted bodies, species/<name>.hero.ts) and its place in FaunaSystem: the mesh is closed,
// carries the rig attributes the animated material needs, matches LOD0's size (no pop at the switch), and the system
// draws it only for the nearest animals within HERO_RANGE_M, capped by quality, falling back to LOD0 until it is built.
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventBus, type QualityLevel, type SimContext } from '../../src/core/context';
import { defaultWeather } from '../../src/core/types';
import { createWorldEnvironment } from '../../src/sim/worldEnvironment';
import { eraById } from '../../src/world/era/registry';
import { setEra } from '../../src/world/era/eraState';
import { CREATURE_ART } from '../../src/world/fauna/art';
import { createFaunaSystem, HERO_MAX, HERO_RANGE_M, type FaunaArt, type FaunaSystemImpl } from '../../src/world/fauna/FaunaSystem';
import { countingTerrain } from '../../src/world/fauna/habitat';
import { MAX_HERD_SIZE } from '../../src/world/fauna/presets';
import { ROSTERS } from '../../src/world/fauna/roster';
import { buildFaunaSpecies } from '../../src/world/fauna/species/index';
import { HERO_SCULPTS, type HeroSculpt } from '../../src/world/fauna/heroes';
import { BONE_COUNT, type FaunaSpeciesId } from '../../src/world/fauna/types';
import { openLoops, type OpenLoop } from './helpers/meshLoops';

/** A close-up mesh's triangles at most (a worker builds it in a few seconds; up to HERO_TOTAL of them draw). */
const HERO_TRIS_MAX = 100000;
/** Boundary loops a species leaves open on purpose (none yet: the wing membranes are closed slabs). */
const OPEN_BY_DESIGN: Partial<Record<FaunaSpeciesId, (l: OpenLoop) => boolean>> = {};

beforeAll(() => setEra('cretaceous'));
afterAll(() => setEra('present'));

for (const [id, sculpt] of Object.entries(HERO_SCULPTS) as [FaunaSpeciesId, HeroSculpt][]) {
  describe(`the ${id} close-up mesh`, () => {
    let built: ReturnType<HeroSculpt>;
    let lod0: THREE.BufferGeometry;
    beforeAll(() => {
      built = sculpt();
      lod0 = buildFaunaSpecies(id).lod0;
    }, 60000);

    it('stays within its triangle budget', () => {
      expect(built.triangles).toBeLessThanOrEqual(HERO_TRIS_MAX);
      expect(built.triangles).toBeGreaterThan(20000);
    });
    it('is closed (no hole through the head or anywhere else)', () => {
      const open = openLoops(built.geometry).filter((l) => !(OPEN_BY_DESIGN[id]?.(l) ?? false));
      expect(open.length, open.slice(0, 6).map((l) => `${(l.span * 100).toFixed(1)} cm @ ${l.centroid.map((v) => v.toFixed(2))}`).join('; ')).toBe(0);
    });
    it('carries valid rig attributes and the skin size', () => {
      const g = built.geometry;
      for (const a of ['position', 'normal', 'color', 'aBone', 'aBoneW', 'aRig', 'aSkin']) expect(g.getAttribute(a), a).toBeTruthy();
      const bone = g.getAttribute('aBone');
      const w = g.getAttribute('aBoneW');
      const col = g.getAttribute('color');
      const skin = g.getAttribute('aSkin');
      const lodBones = new Set(Array.from(lod0.getAttribute('aBone').array as Float32Array));
      for (let i = 0; i < bone.count; i++) {
        const b = bone.getX(i);
        expect(Number.isInteger(b) && b >= 0 && b < BONE_COUNT).toBe(true);
        // Only bones the lofted tiers use (the pose animates nothing else for this species).
        expect(lodBones.has(b), `bone ${b}`).toBe(true);
        expect(w.getX(i) >= 0 && w.getX(i) <= 1).toBe(true);
        expect(skin.getX(i) >= 0 && skin.getX(i) < 0.03).toBe(true);
        for (let c = 0; c < 3; c++) expect(col.getComponent(i, c)).toBeGreaterThan(0);
      }
    });
    it('matches LOD0 in size, so the switch does not move the silhouette', () => {
      const g = built.geometry;
      g.computeBoundingBox();
      lod0.computeBoundingBox();
      const a = g.boundingBox!;
      const b = lod0.boundingBox!;
      const len = b.max.x - b.min.x;
      const tol = Math.max(0.25, 0.02 * len);
      expect(Math.abs(a.min.x - b.min.x)).toBeLessThan(tol);
      expect(Math.abs(a.max.x - b.max.x)).toBeLessThan(tol);
      expect(Math.abs(a.max.y - b.max.y)).toBeLessThan(Math.max(0.2, 0.015 * len));
      expect(Math.abs(a.min.y - b.min.y)).toBeLessThan(0.05);
      expect(Math.abs(a.max.z - b.max.z)).toBeLessThan(tol);
    });
  });
}

describe('FaunaSystem close-up tier', () => {
  const N0 = 40000;
  const E0 = 40000;
  interface Draw {
    species: string;
    lod: { count: number }[];
    hero: { count: number; mesh: THREE.Mesh } | null;
    heroState: number;
  }
  // The animals stand on the real terrain there.
  const G = countingTerrain().height(N0 + 60, E0);
  function boot(quality: QualityLevel, requests: { n: number }) {
    const stub = buildFaunaSpecies('tyrannosaurus').lod0;
    const art: FaunaArt = {
      build: CREATURE_ART.build,
      materials: CREATURE_ART.materials,
      hasHero: (sp) => sp === 'tyrannosaurus',
      hero: (sp) => {
        requests.n++;
        return sp === 'tyrannosaurus' ? Promise.resolve(stub) : null;
      },
    };
    const weather = { ...defaultWeather(), timeOfDay: 12, cloudCover: 0.35, windSpeedKt: 6 };
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 400000);
    const state = { position: { x: N0, y: E0, z: -(G + 5) }, velocity: { x: 0, y: 0, z: 0 }, tas: 0, altitudeAGL: 5 };
    const ctx = { scene: new THREE.Scene(), camera, state, weather, env: createWorldEnvironment(weather), sky: { dayFactor: 1 }, simTime: 0, quality, events: createEventBus() } as unknown as SimContext;
    const sys = createFaunaSystem(eraById('cretaceous'), { terrain: countingTerrain(), art }) as FaunaSystemImpl;
    sys.init(ctx);
    for (let h = 0; h < sys.herds.capacity; h++) sys.herds.release(h);
    for (let i = 0; i < sys.flyers.capacity; i++) sys.flyers.release(i);
    for (let i = 0; i < sys.agents.capacity; i++) sys.agents.release(i);
    // Standing beside the animals' path, 5 m up, looking north along it.
    camera.position.set(E0, G + 5, -N0);
    camera.lookAt(E0, G + 3, -(N0 + 1000));
    camera.updateMatrixWorld();
    const entry = ROSTERS.cretaceous.entries.findIndex((e) => e.species === 'tyrannosaurus');
    const add = (ahead: number, size: number): number =>
      sys.herds.spawn({ north: N0 + ahead, east: E0, ground: G, size, entry, scale: 1, variant: 0, seed: 11 + ahead, heading: 0, pinned: true, species: 'tyrannosaurus' }, -1);
    const rex = (): Draw => (sys as unknown as { draws: Draw[] }).draws.find((d) => d.species === 'tyrannosaurus')!;
    return { sys, ctx, add, rex };
  }
  const frame = (sys: FaunaSystemImpl, ctx: SimContext): void => sys.update(1 / 60, ctx);

  it('draws LOD0 until the close-up is built, then the nearest animals at the close-up, capped by quality', async () => {
    const req = { n: 0 };
    const { sys, ctx, add, rex } = boot('high', req);
    add(50, 3);
    frame(sys, ctx);
    expect(req.n).toBe(1);
    // The draw exists from init (warm-up), with no instances until the build lands.
    expect(rex().heroState).toBe(1);
    expect(rex().hero!.count).toBe(0);
    const total = (): number => rex().lod.reduce((a, l) => a + l.count, 0) + (rex().hero?.count ?? 0);
    expect(total()).toBe(3);
    expect(rex().lod[0].count).toBeGreaterThan(0);
    await Promise.resolve();
    await Promise.resolve();
    frame(sys, ctx);
    expect(rex().heroState).toBe(2);
    expect(rex().hero!.count).toBe(HERO_MAX.high);
    expect(total()).toBe(3);
    expect(rex().hero!.mesh.visible).toBe(true);
    frame(sys, ctx);
    expect(req.n).toBe(1);
    sys.dispose();
  });

  it('gives the close-up to the nearest animal, not the first one drawn', async () => {
    const { sys, ctx, add, rex } = boot('medium', { n: 0 });
    add(60, 4);
    frame(sys, ctx);
    await Promise.resolve();
    await Promise.resolve();
    for (let f = 0; f < 4; f++) frame(sys, ctx);
    const d = rex();
    expect(d.hero!.count).toBe(1);
    const H = (sys as unknown as { herds: { mE: Float64Array; mN: Float64Array; mH: Float64Array; size: Int32Array; active: Uint8Array; capacity: number } }).herds;
    const cam = ctx.camera.position;
    const dist = (e: number, h: number, n: number): number => Math.hypot(e - cam.x, h - cam.y, -n - cam.z);
    let nearest = Infinity;
    for (let h = 0; h < H.capacity; h++) {
      if (!H.active[h]) continue;
      for (let k = 0; k < H.size[h]; k++) {
        const i = h * MAX_HERD_SIZE + k;
        nearest = Math.min(nearest, dist(H.mE[i], H.mH[i], H.mN[i]));
      }
    }
    const a = (d.hero as unknown as { array: Float32Array }).array;
    // aInstA = (east, alt, north, yaw)
    expect(dist(a[0], a[1], a[2])).toBeCloseTo(nearest, 3);
    sys.dispose();
  });

  it(`draws no close-up beyond ${HERO_RANGE_M} m, and none on low quality`, async () => {
    const far = boot('high', { n: 0 });
    far.add(HERO_RANGE_M + 150, 2);
    frame(far.sys, far.ctx);
    await Promise.resolve();
    await Promise.resolve();
    frame(far.sys, far.ctx);
    expect(far.rex().heroState).toBe(2);
    expect(far.rex().hero!.count).toBe(0);
    expect(far.rex().hero!.mesh.visible).toBe(false);
    far.sys.dispose();

    const low = boot('low', { n: 0 });
    low.add(40, 2);
    frame(low.sys, low.ctx);
    await Promise.resolve();
    await Promise.resolve();
    frame(low.sys, low.ctx);
    expect(low.rex().hero?.count ?? 0).toBe(0);
    low.sys.dispose();
  });
});
