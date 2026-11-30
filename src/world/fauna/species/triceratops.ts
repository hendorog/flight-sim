// Triceratops horridus (Hell Creek ceratopsian, ~67 Ma): 8.5 m beak to tail, ~2.9 m at the hips. Rig 3 (ceratopsian).
// The export names are fixed: createTriceratops() (species/index.ts FAUNA_SPECIES.triceratops.build) and
// TRICERATOPS_RENDER (.render).
//
// Body plan (rig.ts): one loft from the short tail tip to the parrot beak (a wide barrel body highest over the hips,
// the back sloping down to low shoulders, a short neck, a deep, blunt skull carried with the face level, the beak at
// elbow height), the frill (a broad fan rising steeply behind the skull, its sides wrapping down to the cheeks), two
// long brow horns curving forward and a short nasal horn by the hooked beak, and four thick limbs (massive hind legs
// with a broad thigh, shorter forelimbs with the elbow set back). The frill and the horns are rigid on the head bone;
// the beak's lower half is on the jaw (types.ts BONE_ALIAS.ceratopsian). Origin on the ground under the hips.
//
// Colour: a COLOUR MASS for the windscreen (a herd of 7 at 400-1500 m is 6-20 px a body): a dark grey-olive body
// with a pale belly; the frill in the body's colour with a faint warm wash at its centre and a paler beaded rim; grey
// horns with dark tips. Linear albedo 0.03-0.16.
//
// The pose (poses/ceratopsian.ts) places the feet by two-link IK about the pivots and sub-joints below (the hip /
// shoulder pivot, the knee / elbow and the ankle / wrist).

import * as THREE from 'three';
import { BONE, type CreatureMeshSet, type SpeciesRender } from '../types';
import {
  capSweep,
  chainWeight,
  clampAlbedo,
  identityFold,
  loftSpec,
  mixRGB,
  mottle,
  packPivots,
  packSubJoints,
  Profile,
  res,
  RigMesh,
  RigPath,
  scaleRGB,
  smoothstep,
  SUB_FORE,
  SUB_HIND,
  tubeSpec,
  type BuiltLod,
  type Joint,
  type RGB,
  type Vec3,
} from '../rig';

export const TRICERATOPS_LENGTH_M = 8.5;

// Spine (section centre line), x forward, y up. Tail tip (-3.7) to beak tip (4.8) = 8.5 m.
export const SPINE: Vec3[] = [
  [-3.7, 1.3, 0],
  [-2.8, 1.56, 0],
  [-1.8, 1.9, 0],
  [-0.8, 2.1, 0],
  [0.0, 2.15, 0],
  [1.0, 2.05, 0],
  [1.9, 1.85, 0],
  [2.5, 1.72, 0],
  [3.1, 1.6, 0],
  [3.4, 1.55, 0],
  [3.7, 1.47, 0],
  [4.0, 1.4, 0],
  [4.3, 1.37, 0],
  [4.5, 1.36, 0],
  [4.64, 1.31, 0],
  [4.74, 1.2, 0],
  [4.8, 1.06, 0],
];

// Section by station x: halfWidth, halfTop, halfBottom, superellipse exponent. The barrel is widest over the belly.
export const SECTION = new Profile([
  [-3.72, 0.02, 0.02, 0.02, 2.0],
  [-3.0, 0.18, 0.22, 0.2, 2.1],
  [-2.0, 0.4, 0.46, 0.42, 2.2],
  [-1.0, 0.76, 0.66, 0.76, 2.4],
  [0.0, 1.0, 0.75, 1.05, 2.5],
  [1.0, 1.1, 0.72, 1.08, 2.5],
  [1.9, 0.88, 0.6, 0.84, 2.4],
  [2.5, 0.58, 0.5, 0.54, 2.2],
  [3.1, 0.5, 0.6, 0.5, 2.3],
  // The skull: deep and blunt, carried with the face level (the beak tip at elbow height). A high roof over the horn
  // cores, a level jaw line, the snout's front near upright down to the rostral beak, hooked down in front of the
  // lower beak (the spine drops there, so the last sections tip down). Depth at the nasal horn ~ half beak-to-eye.
  [3.4, 0.52, 0.67, 0.47, 2.6],
  [3.7, 0.44, 0.67, 0.42, 2.6],
  [4.0, 0.36, 0.61, 0.35, 2.6],
  [4.3, 0.29, 0.5, 0.29, 2.5],
  [4.5, 0.23, 0.4, 0.23, 2.4],
  [4.64, 0.17, 0.26, 0.16, 2.3],
  [4.74, 0.1, 0.13, 0.09, 2.2],
  [4.8, 0.02, 0.02, 0.02, 2.0],
]);

export const SPINE_JOINTS_TAIL: Joint[] = [
  { at: -0.9, bone: BONE.tail1, blend: 0.4 },
  { at: -1.9, bone: BONE.tail2, blend: 0.4 },
  { at: -2.8, bone: BONE.tail3, blend: 0.35 },
];
export const SPINE_JOINTS_FRONT: Joint[] = [
  { at: 1.0, bone: BONE.spine1, blend: 0.5 },
  { at: 1.9, bone: BONE.spine2, blend: 0.4 },
  { at: 2.5, bone: BONE.neck1, blend: 0.2 },
  { at: 2.85, bone: BONE.neck2, blend: 0.15 },
  { at: 3.1, bone: BONE.head, blend: 0.12 },
];
/** Jaw pivot station: the beak's lower half forward of it is on the jaw. */
export const JAW_X = 3.95;

// Limb joints (right side; the left mirrors z). The IK in the pose works in the side view (x, y) of these.
/** Hind leg: hip pivot, knee, ankle (body space, right side). */
export const TRICERATOPS_HIP: Vec3 = [0.0, 2.1, 0.72];
export const TRICERATOPS_KNEE: Vec3 = [0.35, 1.15, 0.8];
export const TRICERATOPS_ANKLE: Vec3 = [0.0, 0.3, 0.8];
/** Foreleg: shoulder pivot, elbow (set back), wrist. */
export const TRICERATOPS_SHOULDER: Vec3 = [2.05, 1.85, 0.72];
export const TRICERATOPS_ELBOW: Vec3 = [1.8, 1.1, 0.95];
export const TRICERATOPS_WRIST: Vec3 = [2.08, 0.32, 0.92];

export const HIND: Vec3[] = [TRICERATOPS_HIP, [0.2, 1.65, 0.78], TRICERATOPS_KNEE, [0.18, 0.72, 0.8], TRICERATOPS_ANKLE, [0.1, 0.12, 0.8], [0.34, 0.05, 0.8]];
export const FORE: Vec3[] = [TRICERATOPS_SHOULDER, [1.9, 1.48, 0.86], TRICERATOPS_ELBOW, [1.94, 0.72, 0.95], TRICERATOPS_WRIST, [2.14, 0.12, 0.92], [2.3, 0.05, 0.92]];

// The frill: a broad, solid fan rising steeply behind the skull roof, its forward face tilted up 22 deg (the plate at
// 68 deg to the ground: its rounded crest stands above the hips), its sides curling forward and down to just behind
// the eye and the cheek, wrapping the neck. Centre, plane normal (the forward face) and in-plane "up" (toward the crest).
export const FRILL_C: Vec3 = [2.76, 2.4, 0];
export const FRILL_TILT = (22 * Math.PI) / 180;
export const FRILL_N: Vec3 = [Math.cos(FRILL_TILT), Math.sin(FRILL_TILT), 0];
export const FRILL_UP: Vec3 = [-Math.sin(FRILL_TILT), Math.cos(FRILL_TILT), 0];
export const FRILL_W = 0.95; // half-width (z), before the sides wrap in
export const FRILL_TOP = 0.95; // toward the crest
export const FRILL_BOT = 0.3; // down into the skull
export const FRILL_THICK = 0.1; // half-thickness
/**
 * The frill's sides curl forward, droop and wrap in toward the cheeks (the squamosal margins around the skull): at
 * u = z / FRILL_W the plate's centre moves FRILL_CUP u^2 along FRILL_N and FRILL_DROOP u^2 down FRILL_UP, and z narrows
 * by FRILL_PINCH u^2 (u^2 capped at 1 beyond the rim, so the map stays one-to-one for the close-up's field). The crest
 * stays a broad elliptical arc; the lower sides reach the cheek behind the eye.
 */
export const FRILL_CUP = 0.45;
export const FRILL_DROOP = 0.75;
export const FRILL_PINCH = 0.2;
/**
 * Bend a point of the flat plate (in place): the shape both the lofted tiers and the close-up use. The lower sides
 * wrap in and droop the most; toward the crest the plate stays broad, so the upper edge is a wide elliptical arc.
 */
export function frillBendPoint(p: { x: number; y: number; z: number }): void {
  const u = p.z / FRILL_W;
  const q = Math.min(1, u * u);
  const v = ((p.x - FRILL_C[0]) * FRILL_UP[0] + (p.y - FRILL_C[1]) * FRILL_UP[1]) / FRILL_TOP;
  const low = smoothstep(0.75, -0.1, v);
  const droop = FRILL_DROOP * q * (0.45 + 0.55 * low);
  p.x += FRILL_N[0] * FRILL_CUP * q - FRILL_UP[0] * droop;
  p.y += FRILL_N[1] * FRILL_CUP * q - FRILL_UP[1] * droop;
  p.z *= 1 - FRILL_PINCH * q * low;
}
/**
 * The flat plate's (u, v, n) of a bent point: u = z / FRILL_W, v along FRILL_UP and n along FRILL_N from FRILL_C, m.
 * The bend moves a point by functions of its own (u, v) only, so a few fixed-point steps on (u, v) invert it.
 */
export function frillUnbend(p: { x: number; y: number; z: number }): [number, number, number] {
  const dx = p.x - FRILL_C[0];
  const dy = p.y - FRILL_C[1];
  const vb = dx * FRILL_UP[0] + dy * FRILL_UP[1];
  const nb = dx * FRILL_N[0] + dy * FRILL_N[1];
  let z = p.z;
  let v = vb;
  for (let i = 0; i < 8; i++) {
    const q = Math.min(1, (z / FRILL_W) ** 2);
    const low = smoothstep(0.75, -0.1, v / FRILL_TOP);
    v = vb + FRILL_DROOP * q * (0.45 + 0.55 * low);
    z = p.z / (1 - FRILL_PINCH * q * low);
  }
  const u = z / FRILL_W;
  return [u, v, nb - FRILL_CUP * Math.min(1, u * u)];
}
/**
 * Lens rings across the thickness (back face centre -> rim -> front face centre), by LOD: radius factors. The end
 * rings close each face on its centre (the loft has no caps): 0.005 (a few mm) rather than 0, because the grid's
 * finite-difference normals fall back to +y on a collapsed ring, which would light the back face's centre. LOD2's
 * coarse 3-column lens keeps 0.06: it passes the hole test there (tests/fauna/triceratops.test.ts), and 0.005 left
 * one test ray hitting a single face.
 */
const FRILL_RINGS: Record<'lod0' | 'lod1' | 'lod2', readonly number[]> = {
  lod0: [0.005, 0.6, 0.88, 1, 0.88, 0.6, 0.005],
  lod1: [0.005, 0.75, 1, 0.75, 0.005],
  lod2: [0.06, 1, 0.06],
};

const mirror = (p: Vec3, s: number): Vec3 => [p[0], p[1], p[2] * s];

/** Pivots: rest positions of the bones (parent before child). */
export function triceratopsPivots(): Float32Array {
  return packPivots(
    [
      { bone: BONE.root, at: [0, 2.1, 0], parent: -1 },
      { bone: BONE.spine1, at: [1.0, 2.05, 0], parent: BONE.root },
      { bone: BONE.spine2, at: [1.9, 1.88, 0], parent: BONE.spine1 },
      { bone: BONE.neck1, at: [2.5, 1.74, 0], parent: BONE.spine2 },
      { bone: BONE.neck2, at: [2.85, 1.67, 0], parent: BONE.neck1 },
      { bone: BONE.head, at: [3.1, 1.62, 0], parent: BONE.neck2 },
      { bone: BONE.jaw, at: [JAW_X, 1.3, 0], parent: BONE.head },
      { bone: BONE.tail1, at: [-0.9, 2.08, 0], parent: BONE.root },
      { bone: BONE.tail2, at: [-1.9, 1.82, 0], parent: BONE.tail1 },
      { bone: BONE.tail3, at: [-2.8, 1.45, 0], parent: BONE.tail2 },
      { bone: BONE.legFL, at: mirror(TRICERATOPS_SHOULDER, -1), parent: BONE.spine2 },
      { bone: BONE.legFR, at: TRICERATOPS_SHOULDER, parent: BONE.spine2 },
      { bone: BONE.legHL, at: mirror(TRICERATOPS_HIP, -1), parent: BONE.root },
      { bone: BONE.legHR, at: TRICERATOPS_HIP, parent: BONE.root },
    ],
    { [BONE.wingL]: BONE.spine2, [BONE.wingR]: BONE.spine2 },
  );
}

/** Limb sub-joints (uSub): forelimb elbow, wrist (0, 1); hind knee, ankle (3, 4). */
export function triceratopsSubJoints(): Float32Array {
  const hind = new RigPath(HIND);
  const fore = new RigPath(FORE);
  return packSubJoints({
    [SUB_FORE]: [
      { at: TRICERATOPS_ELBOW, coord: fore.distanceTo(TRICERATOPS_ELBOW) },
      { at: TRICERATOPS_WRIST, coord: fore.distanceTo(TRICERATOPS_WRIST) },
    ],
    [SUB_HIND]: [
      { at: TRICERATOPS_KNEE, coord: hind.distanceTo(TRICERATOPS_KNEE) },
      { at: TRICERATOPS_ANKLE, coord: hind.distanceTo(TRICERATOPS_ANKLE) },
    ],
  });
}

// Colours (linear albedo). Grey-olive body, pale belly; the frill in body colour; grey horns with dark tips.
export const BACK: RGB = [0.07, 0.075, 0.052];
export const SADDLE: RGB = [0.03, 0.032, 0.025];
export const BELLY: RGB = [0.19, 0.18, 0.14];
export const BEAK: RGB = [0.03, 0.027, 0.024];
export const HOOF: RGB = [0.04, 0.036, 0.03];
export const CREAM: RGB = [0.21, 0.2, 0.15];
export const HORN_TIP: RGB = [0.04, 0.035, 0.03];
/** Horn keratin: a grey a little paler than the body. */
export const HORN: RGB = [0.105, 0.1, 0.08];
/** The frill's faint warm display wash (its centre only, mixed at most ~40 %). */
export const FRILL_WARM: RGB = [0.13, 0.075, 0.04];

export function bodyColour(p: THREE.Vector3, n: THREE.Vector3, sectionBottom: number, spineY: number): RGB {
  const below = smoothstep(0.1, -0.75, (p.y - spineY) / Math.max(0.1, sectionBottom));
  const down = smoothstep(0.2, -0.6, n.y);
  let c = mixRGB(BACK, BELLY, Math.max(below * 0.85, down));
  // Dark dorsal saddles, broken up by noise, fading down the flanks.
  const m = mottle(p, 0.4, 5);
  const band = 0.5 + 0.5 * Math.sin(p.x * 2.1 + 1.4 * m);
  const dorsal = smoothstep(-0.5, 0.4, n.y) * (1 - 0.7 * below);
  c = mixRGB(c, SADDLE, smoothstep(0.5, 0.85, band) * dorsal * 0.8);
  c = scaleRGB(c, 0.76 + 0.48 * mottle(p, 0.2, 9) * (0.6 + 0.4 * dorsal));
  const ao = 1 - 0.35 * down * smoothstep(1.3, 0.0, Math.abs(p.z) - 0.2);
  return scaleRGB(c, ao);
}

/**
 * The frill's colour: the body's grey-olive (darker on the back face), a faint warm wash over the middle of the front
 * face, and a paler rim where the epoccipitals bead it. (u, v): the point on the flat plate (frillUnbend).
 */
export function frillColour(p: THREE.Vector3, u: number, v: number, front: boolean): RGB {
  const r = Math.hypot(u, v / (v >= 0 ? FRILL_TOP : FRILL_BOT));
  let c = scaleRGB(BACK, 1.08);
  if (front) c = mixRGB(c, FRILL_WARM, 0.4 * smoothstep(0.8, 0.25, r) * smoothstep(-0.3, 0.2, v));
  c = mixRGB(c, scaleRGB(CREAM, 0.6), 0.35 * smoothstep(0.86, 0.97, r));
  c = scaleRGB(c, 0.8 + 0.4 * mottle(p, 0.15, 13));
  return scaleRGB(c, front ? 1 : 0.8);
}

/**
 * The body loft's path with its rows spent where the shape is: the head (deep face, hooked beak) gets ~2.4x the
 * row density of the trunk, the plain tail ~0.7x. Same curve as SPINE; only the parameter is remapped.
 */
class LoftSpine extends RigPath {
  private readonly warp: Float64Array;
  constructor() {
    super(SPINE);
    const n = 512;
    const tmp = new THREE.Vector3();
    const density = (t: number): number => {
      const x = super.at(t, tmp).x;
      return 0.7 + 0.3 * smoothstep(-2.6, -1.4, x) + 1.4 * smoothstep(2.9, 3.4, x);
    };
    const cum = new Float64Array(n + 1);
    for (let i = 1; i <= n; i++) cum[i] = cum[i - 1] + density((i - 0.5) / n) / n;
    // warp[k]: the curve parameter at uniform loft parameter k / n.
    this.warp = new Float64Array(n + 1);
    let j = 0;
    for (let k = 0; k <= n; k++) {
      const target = (k / n) * cum[n];
      while (j < n && cum[j + 1] < target) j++;
      const f = j < n ? (target - cum[j]) / Math.max(1e-12, cum[j + 1] - cum[j]) : 0;
      this.warp[k] = Math.min(1, (j + f) / n);
    }
  }
  override at(t: number, out: THREE.Vector3): THREE.Vector3 {
    const n = this.warp.length - 1;
    const x = Math.min(1, Math.max(0, t)) * n;
    const i = Math.min(n - 1, Math.floor(x));
    return super.at(this.warp[i] + (this.warp[i + 1] - this.warp[i]) * (x - i), out);
  }
}

/** Build one LOD of the body plan. detail 1 = LOD0; LOD2 uses `minimal` (a body slab, the frill disc, stick legs). */
export function buildTriceratops(detail: number, minimal = false): BuiltLod {
  const mesh = new RigMesh();
  const spine = new RigPath(SPINE);
  const loftSpine = new LoftSpine();
  const tmp = new THREE.Vector3();
  // Watertight ends (capSweep) on every tier but the far one (seen only from kilometres; 60-triangle budget).
  const cap = <G extends Parameters<typeof capSweep>[0]>(g: G, ends?: { start?: boolean; end?: boolean }) => (minimal ? g : capSweep(g, ends));

  // Body loft.
  const rows = minimal ? 4 : detail >= 0.8 ? res(33, detail, 8) : res(30, detail, 8);
  const cols = minimal ? 4 : res(14, detail, 6);
  mesh.add(
    cap(loftSpec(loftSpine, (p) => [SECTION.at(p.x, 1), SECTION.at(p.x, 2), SECTION.at(p.x, 3), SECTION.at(p.x, 4)], rows, cols)),
    (info, out) => {
      const x = info.p.x;
      if (x < 0) chainWeight(-x, BONE.root, SPINE_JOINTS_TAIL.map((j) => ({ ...j, at: -j.at })), out);
      else chainWeight(x, BONE.root, SPINE_JOINTS_FRONT, out);
      const sy = spineYAt(spine, x, tmp);
      // The beak's lower half: below the head's centre line, forward of the jaw pivot.
      if (x > JAW_X && out.bone === BONE.head && info.p.y < sy - 0.05) {
        out.bone = BONE.jaw;
        out.w = smoothstep(JAW_X, JAW_X + 0.25, x);
      }
      let c = bodyColour(info.p, info.n, SECTION.at(x, 3), sy);
      // The keratin beak (upper and lower) over the front of the snout.
      if (x > 4.4) c = mixRGB(c, BEAK, smoothstep(4.42, 4.62, x));
      // The eye, on the side of the face under the brow horn.
      if (Math.hypot(x - 3.58, info.p.y - 1.8) < 0.075 && Math.abs(info.n.z) > 0.5) c = [0.02, 0.018, 0.015];
      out.color = clampAlbedo(c);
    },
  );

  // The frill: a lens swept along its normal (rings by LOD), its sides curled forward, rigid on the head.
  const rings = FRILL_RINGS[minimal ? 'lod2' : detail >= 0.8 ? 'lod0' : 'lod1'];
  // LOD0's 20 columns round the fan's outline (paid for by three body rows).
  const frillCols = minimal ? 3 : detail >= 0.8 ? 20 : res(14, detail, 6);
  const frillPath = new RigPath([
    [FRILL_C[0] - FRILL_N[0] * FRILL_THICK, FRILL_C[1] - FRILL_N[1] * FRILL_THICK, 0],
    [FRILL_C[0], FRILL_C[1], 0],
    [FRILL_C[0] + FRILL_N[0] * FRILL_THICK, FRILL_C[1] + FRILL_N[1] * FRILL_THICK, 0],
  ]);
  const frill = loftSpec(
    frillPath,
    (_p, t) => {
      const x = t * (rings.length - 1);
      const i = Math.min(rings.length - 2, Math.floor(x));
      const k = rings[i] + (rings[i + 1] - rings[i]) * (x - i);
      return [FRILL_W * k, FRILL_TOP * k, FRILL_BOT * k, 2.5];
    },
    rings.length,
    frillCols,
  );
  const lens = frill.position;
  frill.position = (i, j, out) => {
    lens(i, j, out);
    frillBendPoint(out);
  };
  mesh.add(cap(frill), (info, out) => {
    out.bone = BONE.head;
    out.w = 1;
    const [u, v, n] = frillUnbend(info.p);
    out.color = clampAlbedo(frillColour(info.p, u, v, n >= 0));
  });

  // Horns (rigid on the head): two long brow horns, a short nasal horn. Not on LOD2 (the beak stays the forward tip).
  if (!minimal) {
    const horn = (pts: Vec3[], r0: number, hornRows: number, hornCols: number, buriedBase = false): void => {
      const path = new RigPath(pts);
      mesh.add(
        // The base ring (inside the skull) stays under capSweep's 3-row radius, so the thick horn costs no cap rows.
        cap(tubeSpec(path, (t) => { const r = t <= 0 ? Math.min(0.119, r0) : Math.max(0.012, r0 * (1 - t) ** 0.7); return [r, r]; }, hornRows, hornCols, new THREE.Vector3(0, 1, 0)), { start: buriedBase === false, end: true }),
        (info, out) => {
          out.bone = BONE.head;
          out.w = 1;
          const c = mixRGB(mixRGB(BACK, HORN, smoothstep(0.0, 0.3, info.u)), HORN_TIP, smoothstep(0.65, 0.95, info.u));
          out.color = clampAlbedo(scaleRGB(c, 0.9 + 0.2 * mottle(info.p, 0.1, 17)));
        },
      );
    };
    const hr = detail >= 0.8 ? 5 : 2;
    const hc = detail >= 0.8 ? 6 : 3;
    for (const s of [1, -1])
      horn(
        [
          [3.5, 2.1, 0.25 * s],
          [3.72, 2.38, 0.3 * s],
          [4.02, 2.56, 0.33 * s],
          [4.4, 2.65, 0.34 * s],
          [4.78, 2.62, 0.33 * s],
        ],
        0.17,
        hr,
        hc,
      );
    if (detail >= 0.8)
      horn(
        [
          [4.4, 1.42, 0],
          [4.46, 1.82, 0],
          [4.53, 2.06, 0],
        ],
        0.1,
        4,
        5,
        true,
      );
  }

  // Limbs.
  const limb = (pts: Vec3[], side: number, bone: number, hind: boolean): void => {
    const path = new RigPath(pts.map((p) => mirror(p, side)));
    const L = path.length;
    const r = hind
      ? new Profile([
          // A broad flat thigh from hip to knee (~0.85 m from the side), a thick shin, a wide foot.
          [0, 0.58, 0.72],
          [0.15, 0.5, 0.66],
          [0.3, 0.4, 0.52],
          [0.4, 0.34, 0.4],
          [0.5, 0.3, 0.33],
          [0.65, 0.28, 0.29],
          [0.78, 0.26, 0.26],
          [0.88, 0.28, 0.18],
          [1, 0.25, 0.07],
        ])
      : new Profile([
          // A broad upper arm, a thick forearm.
          [0, 0.5, 0.56],
          [0.18, 0.44, 0.5],
          [0.36, 0.34, 0.38],
          [0.44, 0.31, 0.33],
          [0.6, 0.27, 0.28],
          [0.78, 0.24, 0.24],
          [0.9, 0.25, 0.17],
          // The toe ring stays under capSweep's 3-row radius (LOD1's budget).
          [1, 0.17, 0.05],
        ]);
    const lr = minimal ? 2 : res(hind ? 11 : 9, detail, 3);
    const lc = minimal ? 3 : res(hind ? 8 : 7, detail, 3);
    const k = minimal ? 0.85 : 1;
    // The sole's cap is flattened at the ground (a hoof-like pad, not a dome below the foot).
    const sole = cap(tubeSpec(path, (t) => [r.at(t, 1) * k, r.at(t, 2) * k], lr, lc), { end: true });
    const solePos = sole.position;
    sole.position = (i, j, o) => {
      solePos(i, j, o);
      o.y = Math.max(o.y, -0.015);
    };
    mesh.add(sole, (info, out) => {
      const s = info.u * L;
      out.bone = bone;
      out.w = 0.35 + 0.65 * smoothstep(0, 0.5, s);
      out.limb = s;
      const top = smoothstep(0.9, 0.2, s);
      let c = mixRGB(BACK, BELLY, 0.2 + 0.25 * smoothstep(0.2, -0.6, info.n.y));
      c = scaleRGB(c, 0.85 + 0.3 * mottle(info.p, 0.2, 11));
      if (info.u > 0.86) c = mixRGB(c, HOOF, smoothstep(0.86, 0.95, info.u));
      const inner = smoothstep(0.2, -0.6, info.n.z * side);
      c = scaleRGB(c, (1 - 0.3 * top) * (1 - 0.25 * inner));
      out.color = clampAlbedo(c);
    });
  };
  limb(HIND, 1, BONE.legHR, true);
  limb(HIND, -1, BONE.legHL, true);
  limb(FORE, 1, BONE.legFR, false);
  limb(FORE, -1, BONE.legFL, false);

  return { geometry: mesh.build(), triangles: mesh.triangles };
}

function spineYAt(spine: RigPath, x: number, tmp: THREE.Vector3): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = 0.5 * (lo + hi);
    if (spine.at(mid, tmp).x < x) lo = mid;
    else hi = mid;
  }
  return spine.at(0.5 * (lo + hi), tmp).y;
}

/** All LODs, the caster and the shared pivots. */
export function createTriceratops(): CreatureMeshSet {
  const pivots = triceratopsPivots();
  const lod0 = buildTriceratops(1).geometry;
  const lod1 = buildTriceratops(0.3).geometry;
  const lod2 = buildTriceratops(0, true).geometry;
  const caster = buildTriceratops(0.5).geometry;
  return { lod0, lod1, lod2, caster, pivots, lengthM: TRICERATOPS_LENGTH_M };
}

/** The animated material's view of the ceratopsian rig (rig 3). */
export const TRICERATOPS_RENDER: SpeciesRender = Object.freeze({ rig: 'ceratopsian', subJoints: triceratopsSubJoints, fold: identityFold, subBlend: 0.12, skin: 'pebbly' });

/**
 * The limb ends left open because they are buried inside the body (right side; the left mirrors z): every other
 * end is capped (capSweep), so the near tiers are watertight (tests/fauna/watertight.test.ts).
 */
export const TRICERATOPS_BURIED_ENDS: readonly Vec3[] = Object.freeze([TRICERATOPS_HIP, TRICERATOPS_SHOULDER, [4.4, 1.42, 0]] as Vec3[]);
