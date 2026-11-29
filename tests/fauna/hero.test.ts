// The close-up tier (sculpted T. rex, species/tyrannosaurus.hero.ts) and its place in FaunaSystem: the mesh is closed,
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
import { ROSTERS } from '../../src/world/fauna/roster';
import { buildFaunaSpecies } from '../../src/world/fauna/species/index';
import { buildTyrannosaurusHero } from '../../src/world/fauna/species/tyrannosaurus.hero';
import { BONE_COUNT } from '../../src/world/fauna/types';
import { openLoops } from './helpers/meshLoops';

beforeAll(() => setEra('cretaceous'));
afterAll(() => setEra('present'));

describe('the T. rex close-up mesh', () => {
  const built = buildTyrannosaurusHero();
  const g = built.geometry;
  const lod0 = buildFaunaSpecies('tyrannosaurus').lod0;

  it('stays within its triangle budget', () => {
    expect(built.triangles).toBeLessThanOrEqual(100000);
    expect(built.triangles).toBeGreaterThan(20000);
  });
  it('is closed (no hole through the head or anywhere else)', () => {
    expect(openLoops(g).length).toBe(0);
  });
  it('carries valid rig attributes and the skin size', () => {
    for (const a of ['position', 'normal', 'color', 'aBone', 'aBoneW', 'aRig', 'aSkin']) expect(g.getAttribute(a), a).toBeTruthy();
    const bone = g.getAttribute('aBone');
    const w = g.getAttribute('aBoneW');
    const col = g.getAttribute('color');
    const skin = g.getAttribute('aSkin');
    for (let i = 0; i < bone.count; i++) {
      const b = bone.getX(i);
      expect(Number.isInteger(b) && b >= 0 && b < BONE_COUNT).toBe(true);
      expect(w.getX(i) >= 0 && w.getX(i) <= 1).toBe(true);
      expect(skin.getX(i) >= 0 && skin.getX(i) < 0.03).toBe(true);
      for (let c = 0; c < 3; c++) expect(col.getComponent(i, c)).toBeGreaterThan(0);
    }
  });
  it('matches LOD0 in size, so the switch does not move the silhouette', () => {
    g.computeBoundingBox();
    lod0.computeBoundingBox();
    const a = g.boundingBox!;
    const b = lod0.boundingBox!;
    expect(Math.abs(a.min.x - b.min.x)).toBeLessThan(0.25);
    expect(Math.abs(a.max.x - b.max.x)).toBeLessThan(0.25);
    expect(Math.abs(a.max.y - b.max.y)).toBeLessThan(0.2);
    expect(Math.abs(a.min.y - b.min.y)).toBeLessThan(0.05);
  });
});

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
