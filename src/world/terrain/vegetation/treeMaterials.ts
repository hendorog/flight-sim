// Materials for instanced trees. All are MeshStandardMaterial / MeshDepthMaterial patches, so trees are
// lit by the scene's sun and sky, receive shadows and use the log depth buffer like everything else.
//
// Instances come from two attributes (see VegetationSystem): aInstA = (east, ground height, north, tree
// height in m) and aInstB = (yaw, species + 0.99 * rank). The mesh itself sits at the origin.
//
// LOD hand-over is a short screen-door cross-fade: with the same per-pixel threshold, a near tree
// discards exactly the pixels its impostor keeps, so nothing pops and nothing is drawn twice. Far
// impostors are thinned by rank (a tree of rank r shrinks away where the kept fraction drops below r).

import * as THREE from 'three';
import { HEMI_OCT_GLSL, IMPOSTOR_COLS, IMPOSTOR_FRAME, IMPOSTOR_GRID, IMPOSTOR_ROWS } from './impostors';
import { CAMERA_FAR, CAMERA_NEAR } from '../../../core/context';
import { SPECIES_COUNT } from './placement';
import { speciesTints, TREE_BOUND_RADIUS } from './treeModels';
import { era, isPresent } from '../../era/eraState';
import { FLORA } from './flora';

/** Frames across and down the impostor atlas, as a GLSL vec2. */
const ATLAS_FRAMES = `vec2(${(IMPOSTOR_COLS * IMPOSTOR_GRID).toFixed(1)}, ${(IMPOSTOR_ROWS * IMPOSTOR_GRID).toFixed(1)})`;

export interface TreeUniforms {
  uTime: { value: number };
  /**
   * x, y: distances over which near meshes hand over to impostors; z, w: distances over which the
   * impostors thin out to nothing (full density inside z), m.
   */
  uFade: { value: THREE.Vector4 };
  /** Impostors keep full density to this distance, then thin as (d0/d)^1.5. */
  uDensityRange: { value: number };
  /** Viewer position (three.js world); in the shadow pass cameraPosition is the light's, so pass it. */
  uViewPos: { value: THREE.Vector3 };
  /** Near trees cast shadows only within this distance of the viewer, m. */
  uShadowRange: { value: number };
  /** Width of the sun's shadow maps, texels. */
  uShadowMapSize: { value: number };
  /** Distances over which the full tree meshes (LOD 0) hand over to the reduced ones (LOD 1), m. */
  uLodFade: { value: THREE.Vector2 };
  /** Distances over which the impostors of forest trees fade out (z, w of uFade: of open trees), m. */
  uForestFar: { value: THREE.Vector2 };
  /** Distances over which the near meshes of trees outside closed forest hand over (x, y of uFade: forest). */
  uNearOpen: { value: THREE.Vector2 };
  /**
   * Offset of the hand-over dither this frame, 0..1 (DITHER_OFFSETS): it moves the pattern every frame where the frame is
   * stabilised over time.
   */
  uFrame: { value: number };
  [name: string]: { value: unknown };
}

/** Frames after which the hand-over dither repeats. */
export const DITHER_PERIOD = 64;
/**
 * The hand-over dither's offset on each frame of its period: the quarters, shuffled anew every four frames. Any few
 * frames in a row cover [0, 1) evenly, so the history settles on the cross-fade, and there is no preferred step. A
 * sequence with one (a pattern sliding across the screen, golden-ratio steps) is cancelled by the image's own motion
 * at some speed: the dots then travel with the trees and the temporal pass keeps them instead of averaging them (seen
 * at 50 m/s, 150 m up). Dots left after the temporal pass, at rest / at the worst speed: sliding pattern 0.07 / 0.88,
 * golden ratio 0.07 / 0.85, this 0.10 / 0.29 (the seed is the best of 400).
 */
export const DITHER_OFFSETS: readonly number[] = (() => {
  let seed = 141;
  const random = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const out: number[] = [];
  while (out.length < DITHER_PERIOD) {
    const block = [0, 0.25, 0.5, 0.75];
    for (let i = 3; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [block[i], block[j]] = [block[j], block[i]];
    }
    out.push(...block);
  }
  return out;
})();

const INSTANCE_GLSL = /* glsl */ `
attribute vec4 aInstA;
attribute vec2 aInstB;
uniform float uTime;
uniform vec4 uFade;
uniform vec2 uForestFar;
uniform vec2 uNearOpen;
uniform float uDensityRange;
uniform vec3 uViewPos;
uniform float uShadowRange;
uniform float uShadowMapSize;
uniform vec3 uSpeciesTint[${SPECIES_COUNT}];
varying float vFade;
varying vec3 vTint;
float treeSpecies() { return mod(floor(aInstB.y), ${SPECIES_COUNT.toFixed(1)}); }
float treeRank() { return fract(aInstB.y) / 0.99; }
vec3 treeBase() { return vec3(aInstA.x, aInstA.y, -aInstA.z); }
vec3 treeTint() {
  float r = treeRank();
  // Per-tree variation: brightness, and a yellow/blue shift.
  vec3 t = uSpeciesTint[int(treeSpecies())] * (0.7 + 0.55 * fract(r * 37.13));
  return t * mix(vec3(1.12, 1.0, 0.75), vec3(0.88, 1.0, 1.12), fract(r * 91.7));
}
// Per-tree crown width relative to its height.
float treeWidth() { return 0.8 + 0.45 * fract(treeRank() * 13.71); }
vec3 rotY(vec3 p, float c, float s) { return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }
// Impostor thinning: the fraction of trees kept at distance d (full density to uDensityRange, then
// (d0/d)^1.5; may exceed 1), and how far this tree has faded in. A tree is always drawn at its true size: it
// fades in (over the terrain's stand-in for it, terrainMaterial.ts, coloured like it) from where the kept
// fraction reaches its rank to where it reaches THIN_BAND times its rank (37 % closer).
const float THIN_BAND = 2.0;
// Trees outside closed forest (placement.ts): flagged in the species field, ranks scaled by OPEN_RANK; they
// fade out by uFade.w, forest trees (where the canopy shell stands in) by uForestFar.y.
bool treeOpen() { return aInstB.y >= ${SPECIES_COUNT.toFixed(1)}; }
// Mesh-to-impostor hand-over band: forest trees go to impostors sooner (the canopy surrounds them, and from
// above an impostor looks like the mesh); trees in the open, seen side-on, keep the mesh further.
vec2 treeNear() { return treeOpen() ? uNearOpen : uFade.xy; }
float treeKeep(float d) {
  vec2 far = treeOpen() ? uFade.zw : uForestFar;
  return pow(uDensityRange / max(d, 1.0), 1.5) * (1.0 - smoothstep(far.x, far.y, d));
}
float treeThin(float keep) {
  float r = treeRank();
  return smoothstep(0.0, 1.0, clamp((keep - r) / ((THIN_BAND - 1.0) * max(r, 1e-3)), 0.0, 1.0));
}
`;

// Foliage is a rough, porous scatterer: much weaker grazing-angle Fresnel than a smooth dielectric.
export const FOLIAGE_SPECULAR = '#include <lights_physical_fragment>\nmaterial.specularF90 = 0.15;\nmaterial.specularColorBlended *= 0.4;';
// Sky light on foliage: the diffuse irradiance from the environment only. The specular environment lookup
// (two cube-map fetches per fragment, on many layers of foliage) adds nothing visible to rough leaves.
export const FOLIAGE_IBL = /* glsl */ `
#if defined( RE_IndirectDiffuse ) && defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_CUBE_UV )
iblIrradiance += getIBLIrradiance( geometryNormal );
#endif
`;
// A crown's outline is ragged and its leaves translucent, so it does not darken toward the silhouette like a
// solid sphere: lean the shading normal toward the viewer (view space +z) and up, which keeps sunlit and
// shaded sides but removes the dark outline ring.
export const FOLIAGE_NORMAL = 'normal = normalize(normal + vec3(0.0, 0.0, 0.55) + 0.25 * (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);';

/**
 * Logarithmic depth written from the vertex stage instead of per fragment. three's log depth writes
 * gl_FragDepth, which turns off early depth testing, so every covered layer of alpha-tested foliage was
 * fully shaded. Tree cards are small next to their distance, so interpolating the log depth across a card
 * is accurate to far below the spacing between cards and the ground; with it the GPU rejects hidden
 * foliage before shading (the instance lists are sorted front to back).
 */
export const VERTEX_LOG_DEPTH_PARS = /* glsl */ `
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
uniform float logDepthBufFC;
#endif
`;
export const VERTEX_LOG_DEPTH = /* glsl */ `
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
if (isPerspectiveMatrix(projectionMatrix)) gl_Position.z = (log2(max(1e-6, 1.0 + gl_Position.w)) * logDepthBufFC - 1.0) * gl_Position.w;
#endif
`;

/** Apply vertex-stage log depth to a patched shader (see VERTEX_LOG_DEPTH). */
export function useVertexLogDepth(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${VERTEX_LOG_DEPTH_PARS}`)
    .replace('#include <logdepthbuf_vertex>', VERTEX_LOG_DEPTH);
  shader.fragmentShader = shader.fragmentShader.replace('#include <logdepthbuf_fragment>', '');
}

const DITHER_GLSL = /* glsl */ `
varying float vFade;
uniform float uFrame;
// Interleaved gradient noise (Jimenez 2014): a per-pixel threshold in [0, 1).
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
// Hand-over threshold. With MSAA (medium and above) the frame is also stabilised over time (TemporalAA.ts):
// a pattern that moves every frame averages there into a smooth cross-fade, where a fixed stipple would be a
// band of screen-door the scene slides under. Without it (low), a fixed pattern.
float treeDither() {
#ifdef ALPHA_TO_COVERAGE
  return fract(ign(gl_FragCoord.xy) + uFrame);
#else
  return ign(gl_FragCoord.xy);
#endif
}
`;

const NEAR_BEGIN = /* glsl */ `
float tH = aInstA.w;
float tc = cos(aInstB.x), ts = sin(aInstB.x);
vec3 tp = position * tH;
tp.xz *= treeWidth();
// Wind sway grows with the square of the height above the base.
float sway = position.y * position.y * tH * 0.012;
float ph = treeRank() * 40.0;
tp.x += sway * sin(uTime * 1.3 + ph);
tp.z += sway * cos(uTime * 1.1 + ph * 1.7);
vec3 transformed = rotY(tp, tc, ts) + treeBase();
vec2 tNear = treeNear();
vFade = smoothstep(tNear.x, tNear.y, distance(treeBase(), cameraPosition));
`;
// Mesh LODs: LOD 0 hands over to LOD 1 over uLodFade with the same complementary screen-door dither as the
// hand-over to impostors (the two bands do not overlap). Trees wholly handed over (the instance lists keep
// a margin beyond each band) are dropped in the vertex stage rather than rasterised and discarded.
const LOD_VERTEX = /* glsl */ `
uniform vec2 uLodFade;
varying float vLod;
`;
const NEAR_CULL = /* glsl */ `
vLod = smoothstep(uLodFade.x, uLodFade.y, distance(treeBase(), cameraPosition));
#if TREE_LOD == 0
if (vFade >= 1.0 || vLod >= 1.0) transformed = vec3(0.0, -1e6, 0.0);
#else
if (vFade >= 1.0 || vLod <= 0.0) transformed = vec3(0.0, -1e6, 0.0);
#endif
`;
// The fades are a screen-door dither with complementary thresholds: every pixel of a tree in a hand-over band
// is drawn by exactly one of its two representations. (Not alpha-to-coverage, even with MSAA, where it only
// antialiases the leaf edges: two trees each at half coverage get the same sample mask, not complementary
// ones, so half the foliage went missing in every band - a see-through ring travelling with the viewer.)
const NEAR_DISCARD = /* glsl */ `
float tDither = treeDither();
#if TREE_LOD == 0
if (tDither < max(vFade, vLod)) discard;
#else
if (tDither < vFade || tDither >= vLod) discard;
#endif
`;

/** Uniforms every tree material reads besides TreeUniforms. */
function speciesTint(): { uSpeciesTint: { value: THREE.Vector3[] } } {
  // An era with fewer species than slots leaves the rest unused (black).
  const tints = speciesTints().map((t) => new THREE.Vector3(...t));
  while (tints.length < SPECIES_COUNT) tints.push(new THREE.Vector3());
  return { uSpeciesTint: { value: tints } };
}

/**
 * Each species' reach from its axis, tree heights (the widest vertex of its mesh, with a little to spare): the
 * impostors' quads cover the tree and no more. A poplar fills a seventh of the square of its height, and every empty
 * pixel is shaded before it is dropped.
 */
export function speciesReach(geometries: readonly THREE.BufferGeometry[]): { uSpeciesReach: { value: number[] } } {
  const value = new Array<number>(SPECIES_COUNT).fill(TREE_BOUND_RADIUS);
  geometries.slice(0, SPECIES_COUNT).forEach((g, s) => {
    const p = g.getAttribute('position');
    let r2 = 0;
    for (let i = 0; i < p.count; i++) r2 = Math.max(r2, p.getX(i) ** 2 + p.getZ(i) ** 2);
    value[s] = Math.min(TREE_BOUND_RADIUS, Math.sqrt(r2) * 1.02);
  });
  return { uSpeciesReach: { value } };
}

/**
 * Another era (Deep Time) with a palm in its flora: the slot of the palm, whose crown bends as a whole and
 * whose fronds flutter (TREE_PALM, inserted into the near trees' vertex stage only then). -1 otherwise, and
 * always in the present day (whose shaders stay as they are).
 */
function palmSlot(): number {
  if (isPresent()) return -1;
  return FLORA[era().flora].slots.findIndex((s) => s.key === 'sabal');
}

// After NEAR_BEGIN (tp, tH, ph and transformed are its locals). The crown, above the trunk's top two-fifths,
// leans a little more with the gusts than the y^2 sway alone, and each frond flaps up and down, more at its
// tip and faster than the tree sways.
const PALM_SWAY = /* glsl */ `
#ifdef TREE_PALM
if (treeSpecies() == float(TREE_PALM)) {
  float crown = smoothstep(0.55, 0.8, position.y);
  vec3 off = position - vec3(0.03, 0.77, 0.01);
  float reach = length(off);
  float gust = 0.5 + 0.5 * sin(uTime * 0.45 + ph * 0.3);
  vec2 lean = vec2(sin(uTime * 0.9 + ph), cos(uTime * 0.75 + ph * 1.3)) * (0.004 + 0.006 * gust) * crown * tH;
  float flap = sin(uTime * 3.1 + ph + atan(off.z, off.x) * 3.0) * reach * reach * tH * (0.25 + 0.35 * gust) * crown;
  transformed.xz += lean;
  transformed.y += flap;
}
#endif
`;

export function createNearTreeMaterial(foliage: THREE.Texture, uniforms: TreeUniforms, lod: 0 | 1 = 0): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: foliage,
    alphaTest: 0.5,
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.85,
    metalness: 0,
  });
  mat.name = `tree-lod${lod}`;
  mat.defines = { TREE_LOD: lod };
  const palm = palmSlot();
  if (palm >= 0) mat.defines.TREE_PALM = palm;
  const keySuffix = isPresent() ? '' : `-${era().id}`;
  const tint = speciesTint();
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, tint);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${INSTANCE_GLSL}\n${LOD_VERTEX}`)
      .replace(
        '#include <beginnormal_vertex>',
        'vec3 objectNormal = rotY(normal, cos(aInstB.x), sin(aInstB.x));\n#ifdef USE_TANGENT\nvec3 objectTangent = vec3(tangent.xyz);\n#endif',
      )
      .replace('#include <begin_vertex>', `${NEAR_BEGIN}\n${palm >= 0 ? `${PALM_SWAY}\n` : ''}${NEAR_CULL}\nvTint = treeTint();`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${DITHER_GLSL}\nvarying vec3 vTint;\nvarying float vLod;`)
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vTint;')
      .replace('#include <alphatest_fragment>', `#include <alphatest_fragment>\n${NEAR_DISCARD}`)
      // Cards are double-sided but their normals describe the crown volume: undo three's back-face flip.
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>\nnormal *= faceDirection;\n${FOLIAGE_NORMAL}`)
      .replace('#include <lights_physical_fragment>', FOLIAGE_SPECULAR)
      .replace('#include <lights_fragment_maps>', FOLIAGE_IBL);
    useVertexLogDepth(shader);
  };
  mat.customProgramCacheKey = () => `tree-near-v13-${lod}${keySuffix}`;
  return mat;
}

/**
 * Materials for the shadow proxies (treeModels.ts createShadowProxies): `main` draws nothing (every vertex
 * is dropped, so the proxies cost a few vertices in the camera pass), `depth` casts the proxy into the
 * shadow maps with the same instancing and sway as the tree, near the viewer only and not into the
 * coarsest cascades.
 */
export function createShadowProxyMaterials(uniforms: TreeUniforms): { main: THREE.Material; depth: THREE.MeshDepthMaterial } {
  const main = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  main.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', 'vec3 transformed = vec3(0.0, -1e6, 0.0);');
  };
  main.customProgramCacheKey = () => 'tree-proxy-main-v1';
  const depth = new THREE.MeshDepthMaterial();
  depth.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${INSTANCE_GLSL}`)
      .replace(
        '#include <begin_vertex>',
        `${NEAR_BEGIN}\nfloat viewDist = distance(treeBase(), uViewPos);\nif (viewDist > uShadowRange || projectionMatrix[0][0] < 0.001) transformed = vec3(0.0, -1e6, 0.0);`,
      );
    shader.fragmentShader = shader.fragmentShader.replace('#include <logdepthbuf_fragment>', '');
  };
  depth.customProgramCacheKey = () => 'tree-proxy-depth-v1';
  return { main, depth };
}

const REACH_GLSL = /* glsl */ `
uniform float uSpeciesReach[${SPECIES_COUNT}];
// Half-size of a quad facing direction d (its up axis tilted by it) that covers an upright tree about its centre, m.
vec2 treeExtent(float tH, vec3 d) {
  float r = uSpeciesReach[int(treeSpecies())] * tH * treeWidth();
  return vec2(r, ${TREE_BOUND_RADIUS.toFixed(3)} * tH * sqrt(max(0.0, 1.0 - d.y * d.y)) + r * abs(d.y));
}
`;

const IMPOSTOR_VERTEX_HEAD = /* glsl */ `
${INSTANCE_GLSL}
${HEMI_OCT_GLSL}
${REACH_GLSL}
varying vec3 vCamL;
varying vec3 vRayL;
varying vec3 vRayW;
varying vec2 vGrid;
varying float vSpecies;
varying float vYawC;
varying float vYawS;
`;

const IMPOSTOR_BEGIN = /* glsl */ `
float tH = aInstA.w;
float tc = cos(aInstB.x), ts = sin(aInstB.x);
vec3 centre = treeBase() + vec3(0.0, 0.5 * tH, 0.0);
// Trees stand on the exact heightfield, while distant terrain is a coarser mesh that can lie a metre or
// two above or below it: sink far impostors a little, since a buried trunk base is invisible and a
// floating one is not.
centre.y -= clamp((distance(centre, cameraPosition) - 800.0) * 0.0008, 0.0, 2.5);
vec3 toCam = cameraPosition - centre;
float dist = length(toCam);
vec3 d = toCam / dist;
// Thin out with distance (treeThin): the tree fades, never changes size.
float thin = treeThin(treeKeep(dist));
// Coverage: the hand-over from the near mesh (the complement of its dither, by the same distance, from the
// tree's base) and the distance fade, through the same dither (TemporalAA.ts smooths it from medium up).
vec2 tNear = treeNear();
vFade = smoothstep(tNear.x, tNear.y, distance(treeBase(), cameraPosition)) * thin;
// The quad stands at the front of the tree's bounding sphere, facing the camera, and just covers the tree: every
// fragment lies on or behind it (IMPOSTOR_DEPTH). What it shows is worked out per pixel in the tree's own space,
// so any basis will do for it, also straight above.
float wd = treeWidth();
float R = ${TREE_BOUND_RADIUS.toFixed(3)} * tH * max(1.0, wd);
float front = max(dist - R, 0.2);
vec3 right = normalize(cross(abs(d.y) > 0.9999 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0), d));
vec3 up = cross(d, right);
vec2 ext = treeExtent(tH, d);
vec3 transformed = cameraPosition - d * front + right * (position.x * ext.x) + up * (position.y * ext.y);
// Tree space of the bake (height 1, yaw and crown width undone), from the centre: the camera and the ray.
vec3 toLocal = 1.0 / (tH * vec3(wd, 1.0, wd));
vec3 ray = transformed - cameraPosition;
vCamL = vec3(tc * toCam.x - ts * toCam.z, toCam.y, ts * toCam.x + tc * toCam.z) * toLocal;
vRayL = vec3(tc * ray.x - ts * ray.z, ray.y, ts * ray.x + tc * ray.z) * toLocal;
// The baked frames around the view direction, kept in the upper hemisphere.
vec3 dl = normalize(vCamL);
vec2 e = hemiOctEncode(vec3(dl.x, max(dl.y, 0.02), dl.z));
vGrid = clamp((e * 0.5 + 0.5) * ${IMPOSTOR_GRID.toFixed(1)} - 0.5, 0.0, ${(IMPOSTOR_GRID - 1).toFixed(1)});
vRayW = ray;
vSpecies = treeSpecies();
vYawC = tc;
vYawS = ts;
vTint = treeTint();
if (vFade <= 0.0) transformed = vec3(0.0, -1e6, 0.0);
`;

const IMPOSTOR_FRAGMENT_HEAD = /* glsl */ `
${DITHER_GLSL}
${HEMI_OCT_GLSL}
uniform sampler2D tImpAlbedo;
uniform sampler2D tImpNormal;
varying vec3 vCamL;
varying vec3 vRayL;
varying vec3 vRayW;
varying vec2 vGrid;
varying float vSpecies;
varying float vYawC;
varying float vYawS;
varying vec3 vTint;
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
uniform mat4 directionalShadowMatrix[ NUM_DIR_LIGHT_SHADOWS ];
#endif
const float IMP_R = ${TREE_BOUND_RADIUS.toFixed(3)};
vec2 frameUv(vec2 frame, vec2 uv) {
  vec2 quadrant = vec2(mod(vSpecies, ${IMPOSTOR_COLS.toFixed(1)}), floor(vSpecies / ${IMPOSTOR_COLS.toFixed(1)}));
  // Inset by half a texel so bilinear filtering stays inside the frame.
  uv = clamp(uv, 0.5 / ${IMPOSTOR_FRAME.toFixed(1)}, 1.0 - 0.5 / ${IMPOSTOR_FRAME.toFixed(1)});
  return (quadrant * ${IMPOSTOR_GRID.toFixed(1)} + frame + uv) / ${ATLAS_FRAMES};
}
// One frame's view of the point where the pixel's ray (vCamL + t vRayL) meets the tree: the ray meets the frame's
// centre plane, and the depth baked there moves it along the ray to the surface. rgba: albedo and cover; nrm: normal;
// t: the ray parameter of the surface (1 on the quad).
vec4 impFrame(vec2 frame, float lod, bool relief, out vec3 nrm, out float t) {
  vec3 f = hemiOctDecode((frame + 0.5) / ${IMPOSTOR_GRID.toFixed(1)} * 2.0 - 1.0);
  vec3 r = normalize(vec3(f.z, 0.0, -f.x));
  vec3 u = cross(f, r);
  float along = min(dot(vRayL, f), -1e-4);
  t = -dot(vCamL, f) / along;
  vec3 p = vCamL + vRayL * t;
  vec2 uv = vec2(dot(p, r), dot(p, u)) / IMP_R * 0.5 + 0.5;
  vec4 nd = textureLod(tImpNormal, frameUv(frame, uv), lod);
  nrm = nd.xyz * 2.0 - 1.0;
  if (relief) {
    t += (nd.a * 2.0 - 1.0) * IMP_R / along;
    p = vCamL + vRayL * t;
    uv = vec2(dot(p, r), dot(p, u)) / IMP_R * 0.5 + 0.5;
  }
  return textureLod(tImpAlbedo, frameUv(frame, uv), lod);
}
`;

const IMPOSTOR_FRAGMENT_MAIN = /* glsl */ `
// Mip level from the ray's own spread over the tree, atlas texels per pixel (the displaced lookups' derivatives jump
// at every step in depth).
vec3 onTree = vRayL * (length(vCamL) / length(vRayL)) / IMP_R * 0.5;
float fw = max(length(dFdx(onTree)), length(dFdy(onTree))) * ${IMPOSTOR_FRAME.toFixed(1)};
float lod = log2(max(fw, 1.0));
// Hand-over from the near meshes: the complement of their dither (NEAR_DISCARD).
if (treeDither() >= vFade) discard;
// The three frames of the triangle of the frame grid the view direction falls in; the weights are continuous from
// one triangle to the next.
vec2 g0 = floor(min(vGrid, ${(IMPOSTOR_GRID - 1.001).toFixed(3)}));
vec2 gf = vGrid - g0;
bool upper = gf.x + gf.y > 1.0;
vec3 w = upper ? vec3(gf.x + gf.y - 1.0, 1.0 - gf.y, 1.0 - gf.x) : vec3(1.0 - gf.x - gf.y, gf.x, gf.y);
// A frame that would add little is left out altogether: the weights shrink to nothing before a triangle's edge, so
// none switches on or off, and most trees read one or two frames instead of three.
w = max(w - 0.2, 0.0);
w /= w.x + w.y + w.z;
// On trees a few pixels tall the displacement is below a pixel.
bool relief = fw < 12.0;
vec3 n0 = vec3(0.0), n1 = n0, n2 = n0;
float t0 = 1.0, t1 = 1.0, t2 = 1.0;
vec4 c0 = vec4(0.0), c1 = c0, c2 = c0;
if (w.x > 0.0) c0 = impFrame(g0 + (upper ? 1.0 : 0.0), lod, relief, n0, t0);
if (w.y > 0.0) c1 = impFrame(g0 + vec2(1.0, 0.0), lod, relief, n1, t1);
if (w.z > 0.0) c2 = impFrame(g0 + vec2(0.0, 1.0), lod, relief, n2, t2);
float cover = dot(w, vec3(c0.a, c1.a, c2.a));
// Mipmapping averages alpha toward the foliage coverage; sharpen it so distant crowns do not thin out.
float a = cover * (1.0 + 0.3 * lod);
#ifdef ALPHA_TO_COVERAGE
// Antialiased silhouette, as coverage.
diffuseColor.a = smoothstep(0.5, 0.5 + max(fwidth(a), 1e-3), a);
if (diffuseColor.a <= 0.0) discard;
#else
if (a < 0.5) discard;
#endif
// Colour, normal and position of the frames that see the tree here.
vec3 wa = w * vec3(c0.a, c1.a, c2.a) / max(cover, 1e-4);
diffuseColor.rgb = pow(c0.rgb * wa.x + c1.rgb * wa.y + c2.rgb * wa.z, vec3(2.2)) * vTint;
vec3 nl = normalize(n0 * wa.x + n1 * wa.y + n2 * wa.z + vec3(0.0, 1e-4, 0.0));
vec3 impNormalW = vec3(vYawC * nl.x + vYawS * nl.z, nl.y, -vYawS * nl.x + vYawC * nl.z);
float impT = max(dot(wa, vec3(t0, t1, t2)), 1.0);
`;

/**
 * The surface's depth in place of the quad's: the point lies impT times as far along the pixel's ray, so its view
 * depth is impT times the quad's. It is never in front of the quad, which IMPOSTOR_DEPTH_LAYOUT promises the GPU.
 */
const IMPOSTOR_DEPTH = /* glsl */ `
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
gl_FragDepth = log2(1.0 + impT / gl_FragCoord.w) * logDepthBufFC * 0.5;
#elif defined( USE_REVERSED_DEPTH_BUFFER )
{
  const float c = ${(CAMERA_NEAR / (CAMERA_FAR - CAMERA_NEAR)).toExponential(8)};
  gl_FragDepth = min((gl_FragCoord.z + c) / impT - c, gl_FragCoord.z);
}
#else
gl_FragDepth = gl_FragCoord.z;
#endif
`;

/**
 * Shadows looked up at the surface the pixel shows (three interpolates the coordinates over the quad, which stands in
 * front of the whole tree: a crown in its neighbour's shade, and the trunk under it, came out sunlit).
 */
const IMPOSTOR_SHADOW_COORDS = /* glsl */ `
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
vec4 impShadowCoord[ NUM_DIR_LIGHT_SHADOWS ];
{
  vec3 impWorld = cameraPosition + vRayW * impT;
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
    impShadowCoord[ i ] = directionalShadowMatrix[ i ] * vec4( impWorld + impNormalW * directionalLightShadows[ i ].shadowNormalBias, 1.0 );
  }
  #pragma unroll_loop_end
}
#endif
`;
const impostorLights = (): string => `${IMPOSTOR_SHADOW_COORDS}\n${THREE.ShaderChunk.lights_fragment_begin.replaceAll('vDirectionalShadowCoord', 'impShadowCoord')}`;

/**
 * GL_EXT_conservative_depth: the shader only ever moves a fragment away from the viewer, so the GPU may still reject
 * hidden impostors by the quad's depth before shading them (a shader that writes depth otherwise loses that). The
 * directive must stand before any other token, ahead of the declarations three puts first, hence the hook on
 * shaderSource; without the extension the layout is left out and everything else is the same.
 */
const CONSERVATIVE_MARK = '// conservative-depth';
const hooked = new WeakSet<object>();
function conservativeDepth(renderer: THREE.WebGLRenderer): string {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (!gl.getExtension('EXT_conservative_depth')) return '';
  if (!hooked.has(gl)) {
    hooked.add(gl);
    const source = gl.shaderSource.bind(gl);
    gl.shaderSource = (shader, text) =>
      source(shader, text.includes(CONSERVATIVE_MARK) ? text.replace('#version 300 es\n', '#version 300 es\n#extension GL_EXT_conservative_depth : require\n') : text);
  }
  return `${CONSERVATIVE_MARK}\n#ifdef USE_REVERSED_DEPTH_BUFFER\nlayout(depth_less) out highp float gl_FragDepth;\n#else\nlayout(depth_greater) out highp float gl_FragDepth;\n#endif\n`;
}

export function createImpostorMaterial(albedo: THREE.Texture, normal: THREE.Texture, uniforms: TreeUniforms, geometries: readonly THREE.BufferGeometry[] = []): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0 });
  mat.name = 'tree-impostor';
  const extra = { ...speciesTint(), ...speciesReach(geometries), tImpAlbedo: { value: albedo }, tImpNormal: { value: normal } };
  mat.onBeforeCompile = (shader, renderer) => {
    Object.assign(shader.uniforms, uniforms, extra);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${IMPOSTOR_VERTEX_HEAD}`)
      .replace('#include <begin_vertex>', IMPOSTOR_BEGIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `${conservativeDepth(renderer)}#include <common>\n${IMPOSTOR_FRAGMENT_HEAD}`)
      .replace('#include <map_fragment>', `${IMPOSTOR_FRAGMENT_MAIN}\n${IMPOSTOR_DEPTH}`)
      .replace('#include <normal_fragment_maps>', `normal = normalize((viewMatrix * vec4(impNormalW, 0.0)).xyz);\n${FOLIAGE_NORMAL}`)
      .replace('#include <lights_physical_fragment>', FOLIAGE_SPECULAR)
      .replace('#include <lights_fragment_begin>', impostorLights())
      .replace('#include <lights_fragment_maps>', FOLIAGE_IBL);
    useVertexLogDepth(shader);
  };
  mat.customProgramCacheKey = () => 'tree-impostor-v18';
  return mat;
}

/**
 * Shadows of the impostors: in the shadow pass each impostor is a billboard facing the light, alpha-tested
 * against the atlas frame seen from the light's direction - the tree's own silhouette seen from the sun,
 * so the shadow on the ground has the tree's shape and length. It covers the trees beyond the shadow proxies
 * (uShadowRange), with the same distance thinning as the visible impostors, and only in cascades fine
 * enough for a tree to show (texels up to about 8 m: at low sun a 15 m tree's shadow is over 150 m long).
 */
export function createImpostorDepthMaterial(albedo: THREE.Texture, uniforms: TreeUniforms): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide });
  mat.name = 'impostor-depth';
  const extra = { tImpAlbedo: { value: albedo } };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, extra);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${INSTANCE_GLSL}\n${HEMI_OCT_GLSL}\nvarying vec2 vImpUv;\nvarying vec2 vFrame;\nvarying float vSpecies;`)
      .replace('#include <begin_vertex>', IMPOSTOR_SHADOW_BEGIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform sampler2D tImpAlbedo;\nvarying vec2 vImpUv;\nvarying vec2 vFrame;\nvarying float vSpecies;`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${IMPOSTOR_SHADOW_FRAGMENT}`)
      .replace('#include <logdepthbuf_fragment>', '');
  };
  mat.customProgramCacheKey = () => 'tree-impostor-depth-v13';
  return mat;
}

const IMPOSTOR_SHADOW_BEGIN = /* glsl */ `
vec3 transformed = vec3(0.0, -1e6, 0.0);
vImpUv = vec2(0.0);
vFrame = vec2(0.0);
vSpecies = 0.0;
float tH = aInstA.w;
// Orthographic (sun) cascades only, and only those whose half-width is under 8 km.
bool sunCascade = projectionMatrix[3][3] == 1.0 && projectionMatrix[0][0] > 1.0 / 8000.0;
vec3 centre = treeBase() + vec3(0.0, 0.5 * tH, 0.0);
float dist = distance(centre, uViewPos);
// Beyond the shadow proxies, measured as they are (from the tree's base), so every tree has exactly one
// caster: by mid-height, seen from above, a tree at the boundary cast both shadows or neither, and the
// shadows of a row of trees blinked as the boundary swept along it.
if (tH > 0.0 && sunCascade && distance(treeBase(), uViewPos) > uShadowRange) {
  // The visible impostors' thinning (IMPOSTOR_BEGIN), by the distance from the viewer: a shadow map has no
  // partial cover, so the caster of a fading tree stands further back along the light, down to wholly under the
  // ground: its shadow rises out of the foot of the tree instead of coming on at once.
  float thin = treeThin(treeKeep(dist));
  if (thin > 0.0) {
    float R = ${TREE_BOUND_RADIUS.toFixed(3)} * tH;
    centre.y -= clamp((dist - 800.0) * 0.0008, 0.0, 2.5);
    // Toward the light: the shadow camera's +z axis.
    vec3 d = normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]));
    float tc = cos(aInstB.x), ts = sin(aInstB.x);
    vec3 dl = vec3(tc * d.x - ts * d.z, max(d.y, 0.02), ts * d.x + tc * d.z);
    vec2 e = hemiOctEncode(normalize(dl));
    vFrame = floor(clamp((e * 0.5 + 0.5) * ${IMPOSTOR_GRID.toFixed(1)} - 0.5, 0.0, ${(IMPOSTOR_GRID - 1).toFixed(1)}) + 0.5);
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), d));
    vec3 up = cross(d, right);
    // The billboard stands at the back of the crown (seen from the light). Sliding a caster along the light
    // direction leaves its shadow on the ground unchanged, but a flat caster through the crown's centre would
    // cut neighbouring crowns that reach into it with straight-edged shadows, and shade its own front half.
    // (Not displaced by the baked depth either: that shades the canopy shell between the crowns nearly black, and the
    // holes churn as the aircraft moves. Tried: the chase view changed half as much again.)
    // The ground looks its shadow up from a point raised by the map's biases (SunShadows.ts: 1.2 texels along its
    // normal, half a texel toward the light). Raise the caster as much, so its shadow is the same in every cascade: in
    // the coarse ones the lift, 3 m and more, swallowed most of a small tree's shadow, which then grew out of the
    // ground as the finer cascade reached it.
    float texel = 2.0 / (projectionMatrix[0][0] * uShadowMapSize);
    centre += vec3(0.0, 1.2 * texel, 0.0) + d * (0.5 * texel);
    transformed = centre + (right * position.x * treeWidth() + up * position.y) * R - d * (0.7 * R + (1.0 - thin) * tH / max(d.y, 0.15));
    vImpUv = position.xy * 0.5 + 0.5;
    vSpecies = treeSpecies();
  }
}
`;

const IMPOSTOR_SHADOW_FRAGMENT = /* glsl */ `
{
  vec2 quadrant = vec2(mod(vSpecies, ${IMPOSTOR_COLS.toFixed(1)}), floor(vSpecies / ${IMPOSTOR_COLS.toFixed(1)}));
  vec2 uv = clamp(vImpUv, 0.5 / ${IMPOSTOR_FRAME.toFixed(1)}, 1.0 - 0.5 / ${IMPOSTOR_FRAME.toFixed(1)});
  // Mipmapped coverage: a lower threshold keeps the shadow of a distant crown as wide as the crown.
  if (texture2D(tImpAlbedo, (quadrant * ${IMPOSTOR_GRID.toFixed(1)} + vFrame + uv) / ${ATLAS_FRAMES}).a < 0.4) discard;
}
`;
