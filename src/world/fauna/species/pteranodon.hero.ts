// Pteranodon longiceps, close-up tier ("hero"): the azhdarchid-rig sculpt (azhdarchid.hero.ts) with the Pteranodon's
// Look: the long swept-back crest blade, the pale body and the dark membranes. Same rig, attributes and pivots as its
// lofted tiers (pteranodon.ts builds them from the same azhdarchid plan).

import type { BuiltLod } from '../rig';
import { buildAzhdarchidHero } from './azhdarchid.hero';
import { PTERANODON_LOOK } from './pteranodon';

/** Drawn at 0.62 of the Quetzalcoatlus (6.5 m span), with a big crest: a coarser grid on its large parts. */
export function buildPteranodonHero(k = 1): BuiltLod & { samples: number } {
  return buildAzhdarchidHero(PTERANODON_LOOK, k, 1.15);
}
