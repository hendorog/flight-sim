// The close-up tiers ("hero" meshes, sculpt.ts): which species have one, and their builders. Kept apart from the
// species registry so the build worker (heroWorker.ts) imports only the sculpts.

import type { BufferGeometry } from 'three';
import { buildTyrannosaurusHero } from './species/tyrannosaurus.hero';
import type { FaunaSpeciesId } from './types';

export const HERO_BUILDERS: Readonly<Partial<Record<FaunaSpeciesId, () => BufferGeometry>>> = Object.freeze({
  tyrannosaurus: () => buildTyrannosaurusHero().geometry,
});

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
