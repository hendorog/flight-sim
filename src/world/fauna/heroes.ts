// The close-up tiers ("hero" meshes, sculpt.ts): which species have one, and their builders. Kept apart from the
// species registry so the build worker (heroWorker.ts) imports only the sculpts.

import type { BufferGeometry } from 'three';
import type { BuiltLod } from './rig';
import { buildAlamosaurusHero } from './species/alamosaurus.hero';
import { buildQuetzalcoatlusHero, buildSmallAzhdarchidHero } from './species/azhdarchid.hero';
import { buildEdmontosaurusHero } from './species/edmontosaurus.hero';
import { buildPteranodonHero } from './species/pteranodon.hero';
import { buildTriceratopsHero } from './species/triceratops.hero';
import { buildTyrannosaurusHero } from './species/tyrannosaurus.hero';
import type { FaunaSpeciesId } from './types';

/** A close-up build: the geometry, its triangles and the field samples it took. `k` scales the grid (tests: coarse). */
export type HeroSculpt = (k?: number) => BuiltLod & { samples: number };

/** Every species' close-up sculpt (species/<name>.hero.ts). */
export const HERO_SCULPTS: Readonly<Partial<Record<FaunaSpeciesId, HeroSculpt>>> = Object.freeze({
  tyrannosaurus: buildTyrannosaurusHero,
  edmontosaurus: buildEdmontosaurusHero,
  triceratops: buildTriceratopsHero,
  alamosaurus: buildAlamosaurusHero,
  quetzalcoatlus: buildQuetzalcoatlusHero,
  azhdarchidSmall: buildSmallAzhdarchidHero,
  pteranodon: buildPteranodonHero,
});

export const HERO_BUILDERS: Readonly<Partial<Record<FaunaSpeciesId, () => BufferGeometry>>> = Object.freeze(
  Object.fromEntries(Object.entries(HERO_SCULPTS).map(([id, b]) => [id, () => b!().geometry])),
);

/** A geometry's attributes and index as plain arrays (what the worker posts back; the buffers are transferred). */
export interface PackedGeometry {
  attributes: Record<string, { array: Float32Array; itemSize: number }>;
  index: Uint32Array | Uint16Array;
}

export function packGeometry(g: BufferGeometry): { packed: PackedGeometry; transfer: ArrayBuffer[] } {
  const attributes: PackedGeometry['attributes'] = {};
  const transfer: ArrayBuffer[] = [];
  for (const [name, a] of Object.entries(g.attributes)) {
    const array = a.array as Float32Array;
    attributes[name] = { array, itemSize: a.itemSize };
    transfer.push(array.buffer as ArrayBuffer);
  }
  const index = g.getIndex()!.array as Uint32Array | Uint16Array;
  transfer.push(index.buffer as ArrayBuffer);
  return { packed: { attributes, index }, transfer };
}
