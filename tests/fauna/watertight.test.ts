// Watertight close-up bodies: the near tiers (LOD0, LOD1) of the ground megafauna have no open tube ends. An open
// end (a sweep without a cap) shows the sky through the creature close up: the T. rex's snout tip did, as a 20 cm
// hole through the head. Measures every boundary loop (edges used by one triangle) and its span.

import { describe, expect, it } from 'vitest';
import { buildFaunaSpecies } from '../../src/world/fauna/species/index';
import { ALAMOSAURUS_BURIED_ENDS } from '../../src/world/fauna/species/alamosaurus';
import { EDMONTOSAURUS_BURIED_ENDS } from '../../src/world/fauna/species/edmontosaurus';
import { TRICERATOPS_BURIED_ENDS } from '../../src/world/fauna/species/triceratops';
import { TYRANNOSAURUS_BURIED_ENDS } from '../../src/world/fauna/species/tyrannosaurus';
import { openLoops, type OpenLoop } from './helpers/meshLoops';
import type { FaunaSpeciesId } from '../../src/world/fauna/types';

/** Species whose near tiers are watertight, with the limb ends they leave open inside the body (right side). */
const WATERTIGHT: Partial<Record<FaunaSpeciesId, readonly (readonly [number, number, number])[]>> = {
  tyrannosaurus: TYRANNOSAURUS_BURIED_ENDS,
  edmontosaurus: EDMONTOSAURUS_BURIED_ENDS,
  triceratops: TRICERATOPS_BURIED_ENDS,
  alamosaurus: ALAMOSAURUS_BURIED_ENDS,
};

const buried = (l: OpenLoop, ends: readonly (readonly [number, number, number])[]): boolean =>
  ends.some((e) => Math.hypot(l.centroid[0] - e[0], l.centroid[1] - e[1], Math.abs(l.centroid[2]) - e[2]) < 0.2);

describe('watertight near tiers', () => {
  for (const [id, ends] of Object.entries(WATERTIGHT) as [FaunaSpeciesId, readonly (readonly [number, number, number])[]][]) {
    it(`${id}: no open end on LOD0, LOD1 or the caster but the buried limb roots`, () => {
      const set = buildFaunaSpecies(id);
      for (const [name, g] of [['lod0', set.lod0], ['lod1', set.lod1], ['caster', set.caster]] as const) {
        const open = openLoops(g).filter((l) => !buried(l, ends));
        expect(open.length, `${id} ${name}: open loops ${open.map((l) => `${l.span.toFixed(3)} m at ${l.centroid.map((v) => v.toFixed(2))}`).join('; ')}`).toBe(0);
      }
    });
  }
  it('reports the other species', () => {
    for (const id of ['quetzalcoatlus', 'azhdarchidSmall', 'pteranodon'] as FaunaSpeciesId[]) {
      const loops = openLoops(buildFaunaSpecies(id).lod0);
      console.log(`[watertight] ${id} lod0: ${loops.length} open loops, largest ${loops.slice(0, 8).map((l) => `${(l.span * 100).toFixed(1)} cm @ ${l.centroid.map((v) => v.toFixed(2))}`).join('; ')}`);
    }
  });
});
