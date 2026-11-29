// Requests a species' close-up tier (heroes.ts): built in a worker (heroWorker.ts) so the first approach to a
// T. rex never stalls a frame; on the main thread only if the worker fails. Without Worker (node: nothing is drawn)
// there is no close-up tier.

import * as THREE from 'three';
import { HERO_BUILDERS, type PackedGeometry } from './heroes';
import type { FaunaSpeciesId } from './types';

export function hasHero(species: FaunaSpeciesId): boolean {
  return HERO_BUILDERS[species] !== undefined;
}

function unpack(p: PackedGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(p.attributes)) g.setAttribute(name, new THREE.BufferAttribute(a.array, a.itemSize));
  g.setIndex(new THREE.BufferAttribute(p.index, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/** The species' close-up geometry, or null if it has none. */
export function requestHero(species: FaunaSpeciesId): Promise<THREE.BufferGeometry | null> {
  const build = HERO_BUILDERS[species];
  if (!build) return Promise.resolve(null);
  const local = (): THREE.BufferGeometry => build();
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const fallback = (why: unknown): void => {
      console.warn(`[fauna] close-up build worker failed (${species}), building on the main thread:`, why);
      resolve(local());
    };
    try {
      const worker = new Worker(new URL('./heroWorker.ts', import.meta.url), { type: 'module', name: `fauna-hero-${species}` });
      worker.onmessage = (e: MessageEvent<{ packed?: PackedGeometry; error?: string }>) => {
        worker.terminate();
        if (e.data.packed) resolve(unpack(e.data.packed));
        else fallback(e.data.error);
      };
      worker.onerror = (e) => {
        worker.terminate();
        e.preventDefault();
        fallback(e.message);
      };
      worker.postMessage({ species });
    } catch (e) {
      fallback(e);
    }
  });
}
