// Clipped hedges: the mature macrocarpa and pine shelterbelts, kept trimmed into continuous walls (placement.ts
// plantShelterbelts emits them as wall pieces per tree cell). Drawn as one instanced body per piece, sheared so its base
// and top follow the ground between the piece's ends: sides leaning in a little, rounded shoulders, and a surface that
// swells and sinks by a few decimetres as the growth does between cuts (in world space, so it runs on from piece to
// piece; the shadow is cast by the same shape). The foliage is lit as the trees' is (treeMaterials.ts), mottled in
// clumps that fade out by pixel footprint, bare and dark at the foot, with paler fresh growth on top. All the pieces of
// every loaded cell are drawn (a few hundred), so a belt stays solid as far as the cells reach.

import * as THREE from 'three';
import { FOLIAGE_IBL, FOLIAGE_NORMAL, FOLIAGE_SPECULAR } from './treeMaterials';
import { SPECIES, WALL_STRIDE, type TreeCellData } from './placement';

/** The hedge stands this far into the ground at its lower end, m (so it never shows a gap on a slope). */
const FOOT = 1;
/** Foliage colour by species (linear), as the same species' crowns: macrocarpa dark and bluish, pine lighter and yellower. */
const MACROCARPA = new THREE.Color(0.0165, 0.0385, 0.0125);
const PINE = new THREE.Color(0.0225, 0.0385, 0.0125);

const fract = (x: number): number => x - Math.floor(x);

export class HedgeWalls {
  readonly mesh: THREE.InstancedMesh;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly depthMaterial: THREE.MeshDepthMaterial;
  private capacity = 0;
  private readonly m = new THREE.Matrix4();
  private readonly col = new THREE.Color();

  constructor() {
    this.geometry = hedgeBody();
    this.material = createHedgeMaterial();
    this.depthMaterial = createHedgeDepthMaterial();
    this.mesh = this.allocate(256);
  }

  private allocate(n: number): THREE.InstancedMesh {
    this.capacity = n;
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, n);
    mesh.name = 'clipped-hedges';
    mesh.castShadow = true;
    mesh.customDepthMaterial = this.depthMaterial;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    return mesh;
  }

  /** Lay out the pieces of these cells. Returns the mesh to draw (a new one when the capacity had to grow). */
  rebuild(cells: Iterable<TreeCellData>): THREE.InstancedMesh {
    let n = 0;
    for (const c of cells) n += c.walls.length / WALL_STRIDE;
    let mesh = this.mesh;
    if (n > this.capacity) {
      mesh.dispose();
      let cap = this.capacity;
      while (cap < n) cap *= 2;
      mesh = this.allocate(cap);
      (this as { mesh: THREE.InstancedMesh }).mesh = mesh;
    }
    let i = 0;
    for (const c of cells) {
      const w = joinPieces(c.walls);
      for (let o = 0; o < w.length; o += WALL_STRIDE) {
        const [ea, na, ga, eb, nb, gb, h, wide] = [w[o], w[o + 1], w[o + 2], w[o + 3], w[o + 4], w[o + 5], w[o + 6], w[o + 7]];
        // World: x east, y up, z south. Box x along the piece (rising with the ground), y up, z across.
        const dx = eb - ea;
        const dz = -(nb - na);
        const len = Math.hypot(dx, dz) || 1;
        const ux = (-dz / len) * wide;
        const uz = (dx / len) * wide;
        this.m.set(dx, 0, ux, (ea + eb) / 2, gb - ga, h + FOOT, 0, (ga + gb) / 2 - FOOT, dz, 0, uz, -(na + nb) / 2, 0, 0, 0, 1);
        mesh.setMatrixAt(i, this.m);
        // A little variation from belt to belt.
        const v = 0.85 + 0.3 * fract(ea * 0.0137 + na * 0.0071);
        mesh.setColorAt(i++, this.col.copy(w[o + 8] === SPECIES.pine ? PINE : MACROCARPA).multiplyScalar(v));
      }
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    return mesh;
  }

  dispose(): void {
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.depthMaterial.dispose();
  }
}

/**
 * The pieces of a cell with their overlaps taken out: a run's pieces share a point and each reaches a little past it
 * (placement.ts), so their uneven surfaces would cut through each other. Both are ended halfway, where they then meet.
 */
export function joinPieces(walls: ArrayLike<number>): Float64Array {
  const w = Float64Array.from(walls);
  for (let o = WALL_STRIDE; o < w.length; o += WALL_STRIDE) {
    const p = o - WALL_STRIDE;
    const de = w[p + 3] - w[o];
    const dn = w[p + 4] - w[o + 1];
    const over = Math.hypot(de, dn);
    // (The next piece of the same run: it starts before the last one ends, by about a tree's spacing.)
    if (over < 0.01 || over > 5 || w[p + 5] !== w[o + 2] || de * (w[o + 3] - w[o]) + dn * (w[o + 4] - w[o + 1]) <= 0) continue;
    w[p + 3] = w[o] = (w[p + 3] + w[o]) / 2;
    w[p + 4] = w[o + 1] = (w[p + 4] + w[o + 1]) / 2;
  }
  return w;
}

/** Segments along a piece (a couple of metres each). */
const SEGMENTS = 12;
/** Half the cross-section, foot to crown: across (1 = the hedge's half width) and up (1 = its height). */
const SECTION: ReadonlyArray<readonly [number, number]> = [[1, 0], [0.96, 0.5], [0.9, 0.84], [0.72, 0.96], [0.36, 1]];

/** The unit piece: x -0.5..0.5 along it, y 0..1 up, z -0.5..0.5 across; closed at both ends. */
function hedgeBody(): THREE.BufferGeometry {
  const ring = [...SECTION.map(([z, y]) => [0.5 * z, y]), ...[...SECTION].reverse().map(([z, y]) => [-0.5 * z, y])];
  // Outward normals of the section, for a hedge about as wide as it is tall (the instance's scale is undone in the shader).
  const normals = ring.map((_, i) => {
    const a = ring[Math.max(0, i - 1)];
    const b = ring[Math.min(ring.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return [(b[1] - a[1]) / l, -(b[0] - a[0]) / l];
  });
  const pos: number[] = [];
  const nor: number[] = [];
  const idx: number[] = [];
  const n = ring.length;
  for (let s = 0; s <= SEGMENTS; s++) {
    ring.forEach(([z, y], i) => {
      pos.push(s / SEGMENTS - 0.5, y, z);
      nor.push(0, normals[i][1], normals[i][0]);
    });
  }
  for (let s = 0; s < SEGMENTS; s++) {
    for (let i = 0; i + 1 < n; i++) {
      const a = s * n + i;
      idx.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
    }
  }
  for (const end of [0, 1]) {
    const base = pos.length / 3;
    ring.forEach(([z, y]) => {
      pos.push(end - 0.5, y, z);
      nor.push(end * 2 - 1, 0, 0);
    });
    for (let i = 1; i + 1 < n; i++) idx.push(base, ...(end ? [base + i + 1, base + i] : [base + i, base + i + 1]));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}

const HEDGE_NOISE = /* glsl */ `
float hedgeHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float hedgeNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hedgeHash(i), hedgeHash(i + vec3(1, 0, 0)), f.x), mix(hedgeHash(i + vec3(0, 1, 0)), hedgeHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hedgeHash(i + vec3(0, 0, 1)), hedgeHash(i + vec3(1, 0, 1)), f.x), mix(hedgeHash(i + vec3(0, 1, 1)), hedgeHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
`;
/** The uneven surface: pushed in and out across the hedge and up and down on top, by where it stands in the world. */
const HEDGE_SWELL = /* glsl */ `#include <begin_vertex>
{
  vec3 at = (instanceMatrix * vec4(position, 1.0)).xyz;
  float swell = 1.0 * (hedgeNoise(at * 0.31) - 0.5) + 0.55 * (hedgeNoise(at * 0.83 + 7.0) - 0.5);
  transformed.z += sign(position.z) * min(1.0, abs(position.z) * 2.0) * swell * position.y / length(instanceMatrix[2].xyz);
  transformed.y += position.y * position.y * (0.9 * (hedgeNoise(vec3(at.x, 3.0, at.z) * 0.24) - 0.5) + 0.6 * (hedgeNoise(vec3(at.x, 9.0, at.z) * 0.8) - 0.5)) / instanceMatrix[1].y;
}`;

/** The shadow pass: the same swelling body. */
function createHedgeDepthMaterial(): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\n${HEDGE_NOISE}`).replace('#include <begin_vertex>', HEDGE_SWELL);
  };
  mat.customProgramCacheKey = () => 'clipped-hedge-depth-v2';
  return mat;
}

/** Dense clipped foliage, lit as the trees are. */
function createHedgeMaterial(): THREE.MeshStandardMaterial {
  // (The colour comes per instance, by species.)
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0 });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vHedgePos;\nvarying vec2 vHedgeUp;\n${HEDGE_NOISE}`)
      .replace('#include <begin_vertex>', `${HEDGE_SWELL}\nvHedgePos = (instanceMatrix * vec4(transformed, 1.0)).xyz;\nvHedgeUp = vec2(position.y * instanceMatrix[1].y - ${FOOT.toFixed(1)}, position.y);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vHedgePos;\nvarying vec2 vHedgeUp;\n${HEDGE_NOISE}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
// Pixel footprint, m: clumps, sprays and leaves each fade to their mean before they are finer than the pixels.
float hedgeFoot = max(length(dFdx(vHedgePos)), length(dFdy(vHedgePos)));
float hedgeSpray = 1.0 - smoothstep(0.12, 0.45, hedgeFoot);
float hedgeLeaf = 1.0 - smoothstep(0.03, 0.1, hedgeFoot);
{
  // Growth hangs in upright clumps a metre or two across, sprays of leaf on them.
  vec3 q = vHedgePos * vec3(1.0, 0.6, 1.0);
  float big = hedgeNoise(q * 0.75) - 0.5;
  float spray = hedgeNoise(q * 3.3 + 5.0) - 0.5;
  float leaf = hedgeNoise(vHedgePos * 13.0) - 0.5;
  diffuseColor.rgb *= 1.0 + 0.55 * big * (1.0 - smoothstep(0.6, 2.0, hedgeFoot)) + 0.75 * spray * hedgeSpray + 0.8 * leaf * hedgeLeaf;
  // Fresh growth on the shoulders and top; thin and shaded at the foot.
  float top = smoothstep(0.78, 0.98, vHedgeUp.y);
  diffuseColor.rgb *= mix(vec3(1.0), vec3(1.5, 1.38, 1.1), top * (0.8 + 0.6 * big));
  diffuseColor.rgb *= mix(0.5, 1.0, smoothstep(-0.2, 1.8, vHedgeUp.x + big));
}`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
{
  // Lumpy surface: tilt the normal by the clumps' and sprays' slope (in view space).
  vec3 p = vHedgePos * vec3(1.3, 0.8, 1.3);
  float e = 0.35;
  vec3 g = vec3(hedgeNoise(p + vec3(e, 0, 0)) - hedgeNoise(p - vec3(e, 0, 0)), hedgeNoise(p + vec3(0, e, 0)) - hedgeNoise(p - vec3(0, e, 0)),
                hedgeNoise(p + vec3(0, 0, e)) - hedgeNoise(p - vec3(0, 0, e)));
  normal = normalize(normal - 0.75 * (1.0 - smoothstep(0.3, 0.9, hedgeFoot)) * (mat3(viewMatrix) * g));
}
${FOLIAGE_NORMAL}`,
      )
      .replace('#include <lights_physical_fragment>', FOLIAGE_SPECULAR)
      .replace('#include <lights_fragment_maps>', FOLIAGE_IBL);
  };
  mat.customProgramCacheKey = () => 'clipped-hedge-v2';
  return mat;
}
