// How far the trees outside the forests are drawn, for things that stand among them (the town's houses): x the range
// of full density, z where they are gone, w 1 once set. VegetationSystem sets it with the quality; the ground shader has
// the same numbers as uCanopyKeep. Shared by reference as a uniform.

import * as THREE from 'three';
import { OPEN_RANK } from './placement';

export const OPEN_TREE_KEEP = { value: new THREE.Vector4() };

/** GLSL: the share of the open trees not drawn at distance d, m (terrainMaterial.ts tKeepOpen). */
export const OPEN_TREES_MISSING_GLSL = /* glsl */ `
uniform vec4 uOpenTreeKeep;
float openTreesMissing(float d) {
  float keep = min(1.0, pow(uOpenTreeKeep.x / max(d, 1.0), 1.5) / ${OPEN_RANK.toFixed(3)});
  return uOpenTreeKeep.w * (1.0 - keep * (1.0 - smoothstep(0.75 * uOpenTreeKeep.z, uOpenTreeKeep.z, d)));
}
`;
