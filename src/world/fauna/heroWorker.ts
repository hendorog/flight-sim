// Builds a species' close-up tier off the main thread (a sculpted skin takes ~2-3 s of CPU): FaunaSystem asks when
// an animal of that species first comes near (heroBuild.ts requestHero) and swaps the mesh in when it arrives.

import { HERO_BUILDERS, packGeometry } from './heroes';
import type { FaunaSpeciesId } from './types';

self.onmessage = (e: MessageEvent<{ species: FaunaSpeciesId }>) => {
  const build = HERO_BUILDERS[e.data.species];
  if (!build) {
    (self as unknown as Worker).postMessage({ error: `no close-up tier for ${e.data.species}` });
    return;
  }
  const { packed, transfer } = packGeometry(build());
  (self as unknown as Worker).postMessage({ packed }, transfer);
};
