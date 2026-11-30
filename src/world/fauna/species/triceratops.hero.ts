// Triceratops horridus, close-up tier ("hero"): a sculpted skin (sculpt.ts) for the nearest animals, so a pilot who
// lands beside the herd sees an animal rather than a lofted barrel: the deep skull with the hooked keratin beak, the
// nostril under the short nasal horn, the eye under its brow and the two long brow horns in their keratin sheaths,
// the cheek flaring to the epijugal knob, the solid frill with its rim of epoccipitals and the squamosal bars sweeping
// down to the cheeks; a separate lower jaw (the graze chews with it) with the predentary beak and the mouth lining; the
// barrel body with the big feature scales scattered over the flanks; columnar legs, the hind foot's four toes and the
// forefoot's five, the inner ones hoofed.
//
// It is the same animal as the lofted tiers (triceratops.ts): the same spine, limb paths, frill frame and pivots, and
// its vertices carry the same rig attributes (bone, weight, limb coordinate) by the same rules, so the ceratopsian
// pose animates it unchanged and the switch to LOD0 does not move the silhouette. The frill and the horns are rigid
// on the head; the beak's lower half (the jaw mesh) is on the jaw forward of JAW_X, as LOD0's.
//
// Region tags (sculpt primitives) select the attribute rule and the colour.

import * as THREE from 'three';
import { chainWeight, clampAlbedo, mixRGB, mottle, Profile, RigMesh, RigPath, scaleRGB, smoothstep, valueNoise, type BuiltLod, type RGB, type RigVertex, type Vec3 } from '../rig';
import { chain, ellipsoid, loftX, meshSculpt, roundCone, Sculpt, type GridSpacing, type SdfPrim, type V3 } from '../sculpt';
import { BONE } from '../types';
import {
  BACK,
  BEAK,
  BELLY,
  bodyColour,
  FORE,
  FRILL_BOT,
  FRILL_C,
  FRILL_CUP,
  FRILL_DROOP,
  FRILL_N,
  FRILL_PINCH,
  FRILL_TOP,
  FRILL_UP,
  FRILL_W,
  frillBendPoint,
  frillColour,
  frillUnbend,
  HIND,
  HOOF,
  HORN,
  HORN_TIP,
  JAW_X,
  SECTION,
  SPINE,
  SPINE_JOINTS_FRONT,
  SPINE_JOINTS_TAIL,
  TRICERATOPS_ANKLE,
  TRICERATOPS_ELBOW,
  TRICERATOPS_HIP,
  TRICERATOPS_KNEE,
  TRICERATOPS_SHOULDER,
  TRICERATOPS_WRIST,
} from './triceratops';

const T = { body: 1, skull: 2, eye: 3, hind: 4, fore: 5, hoof: 6, horn: 7, frill: 8, beak: 9, jaw: 10, tongue: 11 } as const;

/** The spine's height at station x (the spine is monotone in x), sampled once. */
const spineY = (() => {
  const path = new RigPath(SPINE);
  const p = new THREE.Vector3();
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= 600; i++) {
    path.at(i / 600, p);
    xs.push(p.x);
    ys.push(p.y);
  }
  return (x: number): number => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
    let lo = 0;
    let hi = xs.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (xs[m] < x) lo = m;
      else hi = m;
    }
    const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
    return ys[lo] + (ys[hi] - ys[lo]) * t;
  };
})();

const clampX = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));

// Skull (no lower jaw): station x, top of the skull, the lip line (lower edge of the upper jaw and beak), half-width and
// the section exponent. The skull is widest across the cheeks (the jugals), the snout tall and narrow, the rostral
// beak hooked down at the tip.
// The head is carried with the face level, the beak tip at elbow height (the lofted tiers' skull): a high roof over
// the horn cores, a level mouth line, the snout's front near upright down to the hooked beak.
const SKULL = new Profile([
  [2.95, 2.2, 1.46, 0.44, 2.3],
  [3.2, 2.22, 1.4, 0.52, 2.5],
  [3.45, 2.2, 1.36, 0.52, 2.6],
  [3.7, 2.13, 1.335, 0.45, 2.7],
  [3.95, 2.03, 1.315, 0.37, 2.7],
  [4.2, 1.92, 1.305, 0.31, 2.6],
  [4.45, 1.79, 1.3, 0.25, 2.5],
  [4.62, 1.6, 1.285, 0.19, 2.4],
  [4.72, 1.42, 1.25, 0.13, 2.3],
  [4.8, 1.18, 1.14, 0.05, 2.2],
]);
const SKULL_X0 = 2.95;
const SKULL_X1 = 4.8;
// Lower jaw: station x, top (inside the upper jaw when shut), bottom, half-width (inside the upper jaw's sides).
const JAW = new Profile([
  [3.3, 1.47, 1.24, 0.3],
  [3.5, 1.45, 1.1, 0.34],
  [3.75, 1.425, 1.055, 0.3],
  [4.0, 1.405, 1.05, 0.225],
  [4.25, 1.395, 1.07, 0.165],
  [4.5, 1.385, 1.11, 0.115],
  [4.68, 1.37, 1.15, 0.07],
  [4.77, 1.33, 1.2, 0.03],
]);
const JAW_X0 = 3.3;
const JAW_X1 = 4.77;

/** Skull section at x: [cy, w, top, bot, e] (the centre below mid-height: a rounded roof, a firm lip). */
function skullSec(x: number): number[] {
  const top = SKULL.at(x, 1);
  const lip = SKULL.at(x, 2);
  const cy = lip + 0.42 * (top - lip);
  return [cy, SKULL.at(x, 3), top - cy, cy - lip, SKULL.at(x, 4)];
}

/** Trunk, tail and neck section at x, from the lofted tiers' SECTION; forward of the neck it stays inside the skull. */
function trunkSec(x: number): number[] {
  const sy = spineY(x);
  let w = SECTION.at(x, 1);
  let top = SECTION.at(x, 2);
  let bot = SECTION.at(x, 3);
  if (x > 2.85) {
    const f = smoothstep(2.85, 3.15, x);
    const sx = Math.max(SKULL_X0, x);
    w = Math.min(w, w + (SKULL.at(sx, 3) - 0.08 - w) * f);
    top = Math.min(top, top + (SKULL.at(sx, 1) - 0.12 - sy - top) * f);
  }
  // The throat: from the neck's underside forward between the jaw's rami (inside the jaw's rear).
  if (x > 2.8) {
    const yLow = sy - bot;
    const target = 1.34 - 0.12 * smoothstep(3.2, 3.55, x);
    bot = sy - (yLow + (target - yLow) * smoothstep(2.8, 3.3, x));
  }
  return [sy, w, top, bot, 2.45];
}

const mirrorZ = (p: V3, s: number): V3 => [p[0], p[1], p[2] * s];

/** A frill point (u across, v toward the crest, n along the face normal, m, on the flat plate) in body space. */
function frillPoint(u: number, v: number, n: number): V3 {
  const p = { x: FRILL_C[0] + v * FRILL_UP[0] + n * FRILL_N[0], y: FRILL_C[1] + v * FRILL_UP[1] + n * FRILL_N[1], z: u };
  frillBendPoint(p);
  return [p.x, p.y, p.z];
}

const FRILL_HC = 0.09; // half-thickness at the centre
const FRILL_RIM = 0.04; // half-thickness (and edge radius) at the rim
const FRILL_E = 2.5; // the outline's superellipse exponent (the lofted lens's)

/** The outline's radius factor of the in-plate direction (cu, cv) (unit-free): 1 / superellipse norm. */
function frillOutline(cu: number, cv: number): number {
  return 1 / Math.pow(Math.abs(cu) ** FRILL_E + Math.abs(cv) ** FRILL_E, 1 / FRILL_E);
}

/**
 * The frill: a solid plate on the lofted tiers' outline and bend (triceratops.ts frillBendPoint) that thins from the
 * centre to a rounded rim. The query point is unbent to the flat plate, where it is a rounded slab of varying
 * thickness; the distance is scaled by the bend's slope so it stays a fair lower bound.
 */
function frillPrim(): SdfPrim {
  const sl = 2 * Math.hypot(FRILL_CUP, FRILL_DROOP);
  return {
    d(x, y, z) {
      const [pu, v, w] = frillUnbend({ x, y, z });
      const u = pu * FRILL_W;
      const vs = v >= 0 ? FRILL_TOP : FRILL_BOT;
      const pv = v / vs;
      const r = Math.pow(Math.abs(pu) ** FRILL_E + Math.abs(pv) ** FRILL_E, 1 / FRILL_E);
      const L = Math.sqrt(u * u + v * v);
      // Approximate distance to the outline in the plate, inset by the rim radius.
      const dIn = (r < 1e-9 ? -Math.min(FRILL_W, vs) : ((r - 1) * L) / r) + FRILL_RIM;
      const h = FRILL_RIM + (FRILL_HC - FRILL_RIM) * Math.max(0, 1 - r * r);
      const dz = Math.abs(w) - (h - FRILL_RIM);
      const ox = Math.max(dIn, 0);
      const oz = Math.max(dz, 0);
      const d = Math.sqrt(ox * ox + oz * oz) + Math.min(Math.max(dIn, dz), 0) - FRILL_RIM;
      // The bend's slope, and the sides' squeeze across (flat distances there are up to 1 / (1 - 3 pinch) longer).
      const q = Math.min(1, pu * pu);
      const g = (sl * Math.min(1, Math.abs(pu))) / FRILL_W;
      return (d * (1 - 3 * FRILL_PINCH * q)) / Math.sqrt(1 + g * g);
    },
    lo: [1.95, 1.55, -1.05],
    hi: [3.75, 3.45, 1.05],
    k: 0.1,
    op: 'add',
    tag: T.frill,
  };
}

/**
 * A capsule with an elliptic section, flattened across z (a thin bony sheet seen broadside from the side): from a to
 * b, its in-plane and lateral radii running from rp[0], rz[0] at a to rp[1], rz[1] at b.
 */
function flatCapsule(a: V3, b: V3, rp: [number, number], rz: [number, number], tag: number, k: number): SdfPrim {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
  const pad = Math.max(rp[0], rp[1], rz[0], rz[1]);
  return {
    d(x, y, z) {
      const qx = x - a[0];
      const qy = y - a[1];
      const qz = z - a[2];
      const t = Math.min(1, Math.max(0, (qx * ab[0] + qy * ab[1] + qz * ab[2]) / l2));
      const ex = qx - ab[0] * t;
      const ey = qy - ab[1] * t;
      const ez = qz - ab[2] * t;
      const r1 = rp[0] + (rp[1] - rp[0]) * t;
      const r2 = rz[0] + (rz[1] - rz[0]) * t;
      const e = Math.sqrt((ex * ex + ey * ey) / (r1 * r1) + (ez * ez) / (r2 * r2));
      return (e - 1) * Math.min(r1, r2);
    },
    lo: [Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad, Math.min(a[2], b[2]) - pad],
    hi: [Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad, Math.max(a[2], b[2]) + pad],
    k,
    op: 'add',
    tag,
  };
}

/**
 * The frill's rim ornaments (epoccipitals): round, bead-like bosses all along the margin, from one cheek over the crest
 * to the other, alternately larger and smaller; and the squamosals, the margins' broad sheets down to the cheeks.
 */
function frillParts(): SdfPrim[] {
  const out: SdfPrim[] = [];
  const n = 19;
  for (let i = 0; i < n; i++) {
    // From the left side's margin over the crest to the right's (angle in the plate from +u).
    const a = (-6 + (192 * i) / (n - 1)) * (Math.PI / 180);
    const cu = Math.cos(a);
    const cv = Math.sin(a);
    const f = frillOutline(cu, cv);
    const vs = cv >= 0 ? FRILL_TOP : FRILL_BOT;
    const big = (i % 2 === 0 ? 1 : 0.78) * (0.9 + 0.2 * valueNoise(i * 1.9, 3, 5, 61));
    const c = frillPoint(cu * FRILL_W * f * 0.985, cv * vs * f * 0.985, 0);
    out.push(ellipsoid(c, [0.062 * big, 0.062 * big, 0.062 * big], T.frill, 0.03));
  }
  // The squamosals: the frill's lower lateral margins continue down and in to the back of the cheeks as a broad,
  // thin sheet (flattened capsules, blended into the plate and the skull), wrapping the neck.
  for (const s of [1, -1]) {
    const m = (p: V3): V3 => mirrorZ(p, s);
    out.push(flatCapsule(m(frillPoint(0.78, -0.05, -0.02)), m([3.3, 1.62, 0.47]), [0.12, 0.15], [0.05, 0.07], T.skull, 0.1));
  }
  return out;
}

// The horns (right side): the path and radii of the brow horn (the lofted horn's path), the nasal horn and the
// epijugal (the cheek's knob). Each is a bony core under skin (the body field) and, from a little above its base, a
// keratin sheath (the keratin field, its own mesh): the sheath's edge is a crisp lip, as on a real horn, and the
// skin's scale size never has to blend into the sheath's.
const BROW: Vec3[] = [
  [3.5, 2.1, 0.25],
  [3.72, 2.38, 0.3],
  [4.02, 2.56, 0.33],
  [4.4, 2.65, 0.34],
  [4.78, 2.62, 0.33],
];
const BROW_R = [0.155, 0.12, 0.088, 0.052, 0.013];
const NASAL: Vec3[] = [
  [4.41, 1.7, 0],
  [4.47, 1.88, 0],
  [4.53, 2.06, 0],
];
const NASAL_R = [0.1, 0.062, 0.013];
const EPIJUGAL: Vec3[] = [
  [3.26, 1.42, 0.52],
  [3.27, 1.33, 0.58],
  [3.27, 1.27, 0.605],
];
const EPIJUGAL_R = [0.07, 0.045, 0.02];

/** A horn's chain from t0 to t1 of its path (n points), radii scaled by `scale` and grown by `grow`, mirrored by s. */
function hornChain(ctrl: Vec3[], radii: number[], s: number, t0: number, t1: number, n: number, scale: number, grow: number, tag: number, k: number): SdfPrim[] {
  const path = new RigPath(ctrl.map((c) => [c[0], c[1], c[2] * s] as Vec3));
  const q = new THREE.Vector3();
  const pts: V3[] = [];
  const rs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = t0 + ((t1 - t0) * i) / (n - 1);
    path.at(t, q);
    pts.push([q.x, q.y, q.z]);
    const f = t * (radii.length - 1);
    const j = Math.min(radii.length - 2, Math.floor(f));
    rs.push((radii[j] + (radii[j + 1] - radii[j]) * (f - j)) * scale + grow);
  }
  return chain(pts, rs, tag, k, 0.015);
}

/** Head features of one side: orbit, eye, brow, cheek and epijugal, nostril, horn core. */
function headSide(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  return [
    // The cheek (jugal) flaring out behind and below the eye, ending in the epijugal knob.
    ellipsoid(m([3.32, 1.58, 0.45]), [0.26, 0.2, 0.1], T.skull, 0.1),
    ...hornChain(EPIJUGAL, EPIJUGAL_R, s, 0, 0.6, 3, 0.94, 0, T.skull, 0.05),
    // The brow over the eye, rising into the horn's base.
    ellipsoid(m([3.58, 1.93, 0.4]), [0.13, 0.06, 0.08], T.skull, 0.06),
    // The orbit, carved (the eyeball is its own mesh in it, so the lids meet it in a crisp line).
    ellipsoid(m([3.58, 1.8, 0.52]), [0.08, 0.058, 0.08], T.skull, 0.025, 'sub'),
    // The nostril: a large opening high on the snout's side, under the nasal horn.
    ellipsoid(m([4.5, 1.56, 0.2]), [0.1, 0.07, 0.05], T.skull, 0.025, 'sub'),
    // A hollow ahead of the eye (skin over the antorbital region), shallow.
    ellipsoid(m([3.98, 1.68, 0.35]), [0.14, 0.08, 0.04], T.skull, 0.05, 'sub'),
    // The brow horn's base: the core under skin (the sheath is the keratin field's).
    ...hornChain(BROW, BROW_R, s, 0, 0.3, 3, 0.93, 0, T.skull, 0.07),
  ];
}

/** Every hoof (centre, semi-axes, side): the keratin hooves are their own mesh (hoofField); the toe's skin ends inside. */
const HOOVES: { c: V3; r: V3 }[] = [];
function hoofTip(c: V3, r: V3, tag: number): SdfPrim {
  HOOVES.push({ c, r });
  return ellipsoid([c[0] - r[0] * 0.15, c[1] + 0.004, c[2]], [r[0] * 0.8, r[1] * 0.85, r[2] * 0.85], tag, 0.025);
}

/** One side's legs and feet (s = +1 right, -1 left). */
function limbs(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  const out: SdfPrim[] = [];
  // Hind leg: thigh with its muscles (the iliotibialis in front, the caudofemoralis behind), knee, shin and calf.
  // The thigh is a broad, flat slab of muscle from the hip to the knee (~0.85 m from the side), standing proud of the
  // flank; the knee a knob; a thick shin with the calf behind.
  out.push(roundCone(m(TRICERATOPS_HIP), m(TRICERATOPS_KNEE), 0.5, 0.3, T.hind, 0.3));
  out.push(ellipsoid(m([0.2, 1.6, 0.9]), [0.46, 0.6, 0.3], T.hind, 0.22));
  out.push(ellipsoid(m([-0.3, 1.74, 0.78]), [0.46, 0.5, 0.32], T.hind, 0.25));
  out.push(ellipsoid(m([0.38, 1.16, 0.84]), [0.2, 0.2, 0.2], T.hind, 0.1));
  out.push(roundCone(m(TRICERATOPS_KNEE), m(TRICERATOPS_ANKLE), 0.29, 0.22, T.hind, 0.08));
  out.push(ellipsoid(m([0.1, 0.84, 0.8]), [0.23, 0.34, 0.2], T.hind, 0.1));
  // The hind foot: a short, broad metatarsus on a thick heel pad, four toes (I short) with blunt hooves.
  out.push(roundCone(m(TRICERATOPS_ANKLE), m([0.16, 0.14, 0.8]), 0.21, 0.17, T.hind, 0.06));
  out.push(ellipsoid(m([0.1, 0.09, 0.8]), [0.29, 0.09, 0.24], T.hind, 0.08));
  const toe = (dir: number, len: number, r0: number, z0: number): void => {
    const c = Math.cos(dir);
    const sn = Math.sin(dir);
    const pt = (f: number, y: number): V3 => m([0.25 + c * len * f, y, 0.8 + z0 + sn * len * f]);
    out.push(...chain([pt(0, 0.08), pt(0.55, 0.065), pt(0.8, 0.055)], [r0, r0 * 0.85, r0 * 0.75], T.hind, 0.05, 0.03));
    // The hoof: broad, flat beneath, rounded in front.
    out.push(hoofTip(pt(0.97, 0.042), [len * 0.26, 0.042, r0 * 1.05], T.hind));
  };
  toe(-0.5, 0.19, 0.058, -0.12);
  toe(-0.18, 0.27, 0.074, -0.06);
  toe(0.12, 0.29, 0.077, 0.04);
  toe(0.42, 0.24, 0.066, 0.11);
  // Foreleg: upper arm (the elbow set out and back), the forearm and its muscles.
  // A broad upper arm (the triceps behind, the biceps in front), the elbow's knob, a thick forearm.
  out.push(roundCone(m(TRICERATOPS_SHOULDER), m(TRICERATOPS_ELBOW), 0.42, 0.28, T.fore, 0.25));
  out.push(ellipsoid(m([1.95, 1.5, 0.9]), [0.33, 0.42, 0.26], T.fore, 0.15));
  out.push(ellipsoid(m([1.74, 1.18, 0.98]), [0.17, 0.16, 0.17], T.fore, 0.08));
  out.push(roundCone(m(TRICERATOPS_ELBOW), m(TRICERATOPS_WRIST), 0.26, 0.2, T.fore, 0.06));
  out.push(ellipsoid(m([1.9, 0.82, 0.98]), [0.21, 0.32, 0.18], T.fore, 0.08));
  // The forefoot: a short, columnar hand on its pad, five digits spreading forward and out; I-III hoofed.
  out.push(roundCone(m(TRICERATOPS_WRIST), m([2.15, 0.13, 0.93]), 0.18, 0.16, T.fore, 0.05));
  out.push(ellipsoid(m([2.15, 0.08, 0.93]), [0.21, 0.08, 0.21], T.fore, 0.06));
  const digit = (dir: number, len: number, r0: number, z0: number, hoof: boolean): void => {
    const c = Math.cos(dir);
    const sn = Math.sin(dir);
    const pt = (f: number, y: number): V3 => m([2.24 + c * len * f, y, 0.93 + z0 + sn * len * f]);
    out.push(...chain([pt(0, 0.075), pt(0.6, 0.058), pt(0.82, 0.05)], [r0, r0 * 0.85, r0 * 0.7], T.fore, 0.04, 0.025));
    if (hoof) out.push(hoofTip(pt(0.96, 0.038), [len * 0.27, 0.038, r0], T.fore));
  };
  digit(-0.55, 0.16, 0.054, -0.13, true);
  digit(-0.2, 0.2, 0.06, -0.06, true);
  digit(0.15, 0.19, 0.058, 0.03, true);
  digit(0.5, 0.15, 0.048, 0.1, false);
  digit(0.85, 0.12, 0.04, 0.13, false);
  return out;
}

// Feature scales (the Lane specimen's skin): round, domed studs up to ~18 cm scattered over the back, the upper flanks,
// the neck and the thighs, among the small pebbly scales (the material's, aSkin). Jittered cells, about half filled.
const TUB_CELL = 0.3;
const TUB_R = 0.075;
function tubercles(x: number, y: number, z: number): number {
  const ix = Math.floor(x / TUB_CELL);
  const iy = Math.floor(y / TUB_CELL);
  const iz = Math.floor(z / TUB_CELL);
  const h = valueNoise(ix * 0.5 + 0.21, iy * 0.5 + 0.37, iz * 0.5 + 0.53, 71);
  if (h < 0.45) return 0;
  const j = TUB_CELL / 2 - TUB_R - 0.01;
  const cx = (ix + 0.5) * TUB_CELL + j * (2 * valueNoise(ix * 0.5 + 0.11, iy * 0.5, iz * 0.5, 72) - 1);
  const cy = (iy + 0.5) * TUB_CELL + j * (2 * valueNoise(ix * 0.5, iy * 0.5 + 0.13, iz * 0.5, 73) - 1);
  const cz = (iz + 0.5) * TUB_CELL + j * (2 * valueNoise(ix * 0.5, iy * 0.5, iz * 0.5 + 0.17, 74) - 1);
  const r = Math.hypot(x - cx, y - cy, z - cz) / (TUB_R * (0.75 + 0.55 * h));
  if (r >= 1) return 0;
  // A dome with soft edges (a steep edge aliases into a star on the barrel's coarser grid).
  const b = 1 - r * r;
  return b * Math.sqrt(b) * (0.75 + 0.6 * (h - 0.45));
}

/** A crease's profile across it: 1 on its line, 0 beyond `w`. */
const crease = (d: number, w: number): number => {
  const t = Math.min(1, Math.abs(d) / w);
  return (1 - t * t) * (1 - t * t);
};

/** Skin folds (positive = into the skin): rings round the neck under the frill, the crease behind the shoulder. */
function folds(x: number, y: number, z: number): number {
  const sy = spineY(x);
  const side = smoothstep(0.15, 0.45, Math.abs(z));
  let f = 0;
  // The neck: three loose folds, the skin bunched as the head turns, from under the frill to the throat.
  if (x > 2.2 && x < 3.0) {
    for (const xf of [2.36, 2.54, 2.72]) f += crease(x - xf - 0.06 * (sy - y), 0.05);
    f *= 0.022 * side * smoothstep(sy + 0.15, sy - 0.15, y);
  }
  // Behind the shoulder: a crease down the flank toward the elbow's rear (below the back, where the grid is finer
  // than the crease; over the back it would alias into a ragged ridge).
  if (x > 1.2 && x < 2.2 && y > 0.95) {
    const xf = 1.5 + 0.22 * (y - 1.0);
    f += 0.018 * crease(x - xf, 0.1) * side * smoothstep(0.95, 1.25, y) * smoothstep(sy - 0.1, sy - 0.45, y);
  }
  return f;
}

/** Skin relief at the mesh scale: the feature scales, the folds, rugose skin over the snout. */
function relief(x: number, y: number, z: number, tag: number): number {
  if (tag === T.body && x > -2.6 && x < 2.9) {
    const sy = spineY(x);
    const band = smoothstep(sy - 1.0, sy - 0.45, y);
    return (band > 0 ? -0.032 * band * tubercles(x, y, z) : 0) + folds(x, y, z);
  }
  if (tag === T.hind && y > 0.85) return -0.02 * smoothstep(0.85, 1.4, y) * tubercles(x, y, z);
  if (tag === T.fore && y > 1.1) return -0.016 * smoothstep(1.1, 1.5, y) * tubercles(x, y, z);
  if (tag === T.frill) return -0.012 * tubercles(x * 1.3, y * 1.3, z * 1.3);
  if (tag === T.skull) {
    const sx = clampX(x, SKULL_X0, SKULL_X1);
    const top = smoothstep(SKULL.at(sx, 1) - 0.14, SKULL.at(sx, 1), y);
    // (Not under the beak's sheath, which lies only a few mm proud of the skull.)
    return -0.009 * (valueNoise(x * 20, y * 20, z * 20, 11) - 0.5) * top * smoothstep(3.7, 4.0, x) * smoothstep(4.42, 4.28, x);
  }
  return 0;
}

/** The keratin's relief: fine grooves along the brow horns' sheaths. */
function keratinRelief(x: number, y: number, z: number, tag: number): number {
  if (tag === T.horn && x > 3.45 && y > 2.05) {
    const a = Math.atan2(y - Math.min(2.62, 2.1 + 0.62 * (x - 3.5)), Math.abs(z) - 0.3);
    return 0.0016 * Math.sin(a * 22 + 4 * valueNoise(x * 3, y * 3, z * 3, 7));
  }
  return 0;
}

let bodyField: Sculpt | null = null;
let jawField: Sculpt | null = null;
let keratinField: Sculpt | null = null;
let predentaryField: Sculpt | null = null;
let hoofField: Sculpt | null = null;
let eyeField: Sculpt | null = null;
let rostralField: Sculpt | null = null;

/** The eyeballs: slightly flattened spheres bulging from the orbits. */
export function triceratopsEyeField(): Sculpt {
  if (eyeField) return eyeField;
  eyeField = new Sculpt([ellipsoid([3.58, 1.8, 0.448], [0.048, 0.045, 0.047], T.eye, 0), ellipsoid([3.58, 1.8, -0.448], [0.048, 0.045, 0.047], T.eye, 0)]);
  return eyeField;
}

/** The upper jaw's margin (see triceratopsHeroField), grown by g. */
const skirtSec =
  (g: number) =>
  (x: number): number[] => {
    const lip = SKULL.at(x, 2);
    return [lip + 0.09, SKULL.at(x, 3) * 0.93 + g, 0.12 + g, 0.09 + g, 3.0];
  };
/** The lower jaw's section at x, grown by g. */
const jawSec =
  (g: number) =>
  (x: number): number[] => {
    const top = JAW.at(x, 1);
    const bot = JAW.at(x, 2);
    const cy = top - 0.35 * (top - bot);
    return [cy, JAW.at(x, 3) + g, top - cy + g, cy - bot + g, 2.5];
  };
/** Sheath thickness over the skin, m. */
const SHEATH = 0.005;

/** A half-space carve: removes the side where `f(x, y, z)` (a plane's signed distance) is negative. */
function cutBelow(f: (x: number, y: number, z: number) => number, lo: V3, hi: V3, tag: number): SdfPrim {
  return { d: f, lo, hi, k: 0.004, op: 'sub', tag };
}

/**
 * The keratin field (head bone): the brow horns', nasal horn's and epijugals' sheaths.
 */
export function triceratopsKeratinField(): Sculpt {
  if (keratinField) return keratinField;
  const prims: SdfPrim[] = [];
  for (const s of [1, -1]) {
    prims.push(...hornChain(BROW, BROW_R, s, 0.09, 1, 8, 1, SHEATH, T.horn, 0.01));
    prims.push(...hornChain(EPIJUGAL, EPIJUGAL_R, s, 0.42, 1, 3, 1, SHEATH, T.horn, 0.01));
  }
  prims.push(...hornChain(NASAL, NASAL_R, 1, 0.2, 1, 4, 1, SHEATH, T.horn, 0.01));
  keratinField = new Sculpt(prims, keratinRelief);
  return keratinField;
}

/** The rostral (head bone): the upper beak's sheath, its rear edge slanting from the nostril down to the mouth. */
export function triceratopsRostralField(): Sculpt {
  if (rostralField) return rostralField;
  const prims: SdfPrim[] = [];
  // The rostral: the snout's tip and its margin, a sheath's thickness proud, hooked down at the tip.
  const sk = (x: number): number[] => {
    const [cy, w, top, bot, e] = skullSec(x);
    return [cy, w + SHEATH, top + SHEATH, bot + SHEATH, e];
  };
  prims.push(loftX(4.3, SKULL_X1, sk, [4.2, 1.0, -0.3], [4.9, 1.95, 0.3], T.beak, 0));
  prims.push(loftX(4.3, 4.72, skirtSec(SHEATH), [4.2, 1.0, -0.3], [4.9, 1.62, 0.3], T.beak, 0.04));
  // The hook: the upper beak's tip turned down in front of the lower beak.
  prims.push(roundCone([4.66, 1.36, 0], [4.81, 1.13, 0], 0.1, 0.025, T.beak, 0.07));
  // Its rear edge: x 4.62 at the top of the snout's front down to 4.43 at the mouth.
  const n = Math.hypot(1, 0.45);
  prims.push(cutBelow((x, y) => (x - (4.43 + 0.45 * (y - 1.27))) / n, [4.0, 0.95, -0.4], [4.85, 2.0, 0.4], T.beak));
  rostralField = new Sculpt(prims);
  return rostralField;
}

/** The predentary (jaw bone): the lower beak's sheath over the jaw's tip, turned up into the upper beak. */
export function triceratopsPredentaryField(): Sculpt {
  if (predentaryField) return predentaryField;
  const prims: SdfPrim[] = [loftX(4.32, JAW_X1, jawSec(SHEATH), [4.2, 1.0, -0.25], [4.85, 1.5, 0.25], T.beak, 0)];
  prims.push(roundCone([4.56, 1.13, 0], [4.765, 1.24, 0], 0.052, 0.02, T.beak, 0.04));
  // Its rear edge slants: x 4.4 at the jaw's lower edge to 4.6 at the mouth.
  const n = Math.hypot(1, 0.8);
  prims.push(cutBelow((x, y) => (x - (4.4 + 0.8 * (y - 1.08))) / n, [4.1, 0.95, -0.3], [4.8, 1.45, 0.3], T.beak));
  predentaryField = new Sculpt(prims);
  return predentaryField;
}

/** The hooves (leg bones): broad, flat beneath, rounded in front, over the toes' tips. */
export function triceratopsHoofField(): Sculpt {
  if (hoofField) return hoofField;
  triceratopsHeroField();
  hoofField = new Sculpt(HOOVES.map((h) => ellipsoid(h.c, [h.r[0] + 0.004, h.r[1] + 0.003, h.r[2] + 0.004], T.hoof, 0)));
  return hoofField;
}

/** The body field: trunk, tail and neck, the skull, the frill, the horns, the limbs. */
export function triceratopsHeroField(): Sculpt {
  if (bodyField) return bodyField;
  const prims: SdfPrim[] = [loftX(-3.72, 3.6, trunkSec, [-3.8, 0.8, -1.2], [3.7, 3.0, 1.2], T.body, 0)];
  prims.push(loftX(SKULL_X0, SKULL_X1, skullSec, [2.7, 1.0, -0.62], [4.9, 2.4, 0.62], T.skull, 0.22));
  // The upper jaw's margin: a skirt along the mouth line that keeps the skull full width down to the lip, so it
  // closes over the lower jaw (the skull's own section narrows to nothing at its lower edge).
  prims.push(loftX(3.5, 4.72, skirtSec(0), [3.3, 1.05, -0.55], [4.85, 1.65, 0.55], T.skull, 0.06));
  // The nasal horn's core over the nostrils (its sheath is the keratin field's).
  prims.push(...hornChain(NASAL, NASAL_R, 1, 0, 0.32, 3, 0.92, 0, T.skull, 0.06));
  prims.push(frillPrim(), ...frillParts());
  prims.push(...headSide(1), ...headSide(-1));
  prims.push(...limbs(1), ...limbs(-1));
  // Flat soles: nothing below the ground plane (the bigger pads' blends would reach under it).
  // (Each foot's cut carries its own limb's tag, so the sole stays on that leg.)
  prims.push(cutBelow((_x, y) => y - 0.002, [-0.6, -0.2, -1.4], [1.1, 0.03, 1.4], T.hind));
  prims.push(cutBelow((_x, y) => y - 0.002, [1.5, -0.2, -1.4], [2.8, 0.03, 1.4], T.fore));
  bodyField = new Sculpt(prims, relief);
  return bodyField;
}

/** The lower jaw field: the dentary with the predentary beak, the mouth floor and the tongue. */
export function triceratopsJawField(): Sculpt {
  if (jawField) return jawField;
  const prims: SdfPrim[] = [loftX(JAW_X0, JAW_X1, jawSec(0), [3.15, 0.95, -0.45], [4.85, 1.6, 0.45], T.jaw, 0)];
  // The jaw's tip, turned up into the upper beak (under the predentary's sheath).
  prims.push(roundCone([4.56, 1.13, 0], [4.76, 1.235, 0], 0.046, 0.015, T.jaw, 0.04));
  // The mouth floor between the jaw's rami, and the tongue in it.
  prims.push(ellipsoid([4.05, 1.4, 0], [0.62, 0.05, 0.1], T.jaw, 0.03, 'sub'));
  prims.push(ellipsoid([3.9, 1.35, 0], [0.42, 0.04, 0.09], T.tongue, 0.03));
  jawField = new Sculpt(prims);
  return jawField;
}

/** A limb path sampled for limb coordinates (arc length from the hip or shoulder, side view). */
function samplePath(pts: Vec3[]): [number, number, number][] {
  const path = new RigPath(pts);
  const p = new THREE.Vector3();
  const out: [number, number, number][] = [];
  for (let i = 0; i <= 240; i++) {
    path.at(i / 240, p);
    out.push([p.x, p.y, (i / 240) * path.length]);
  }
  return out;
}
const HIND_S = samplePath(HIND);
const FORE_S = samplePath(FORE);

/** Limb coordinate of a leg or foot point: the arc length of the nearest point of the limb's path (side view). */
function limbCoord(p: THREE.Vector3, samples: [number, number, number][]): number {
  let best = Infinity;
  let s = 0;
  for (const q of samples) {
    const d = (p.x - q[0]) ** 2 + (p.y - q[1]) ** 2;
    if (d < best) {
      best = d;
      s = q[2];
    }
  }
  return s;
}

/** Distance from p to the segment a-b (3D). */
function segDist(p: THREE.Vector3, a: Vec3, b: Vec3): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const t = Math.min(1, Math.max(0, ((p.x - a[0]) * abx + (p.y - a[1]) * aby + (p.z - a[2]) * abz) / (abx * abx + aby * aby + abz * abz)));
  return Math.hypot(p.x - a[0] - abx * t, p.y - a[1] - aby * t, p.z - a[2] - abz * t);
}

const EYE_IRIS: RGB = [0.065, 0.038, 0.016];
const EYE_DARK: RGB = [0.012, 0.01, 0.008];
const LIP: RGB = [0.035, 0.03, 0.026];
const MOUTH: RGB = [0.11, 0.035, 0.03];
const SOLE: RGB = [0.045, 0.04, 0.034];

/**
 * Scale sizes (aSkin), m: one size over all the skin, keratin (horns, beak, hooves) nearly smooth. The detail
 * material's cells are rest position / size, so wherever the size changes across a triangle the pattern crowds into
 * a band of speckle; keeping it constant over the skin keeps the scales clean.
 */
// Small pebbly scales (TRICERATOPS_RENDER.skin 'pebbly': domes, faint seams, no crease network); the studs are geometry.
const SKIN = 0.024;
const KERATIN = 0.003;

/** Horn colour along it (0 base .. 1 tip): body colour at the base, grey keratin, a dark tip (the lofted horn's rule). */
function hornColour(u: number, p: THREE.Vector3): RGB {
  const c = mixRGB(mixRGB(BACK, HORN, smoothstep(0.0, 0.3, u)), HORN_TIP, smoothstep(0.65, 0.95, u));
  return scaleRGB(c, 0.9 + 0.2 * mottle(p, 0.1, 17));
}

const lerpStep = (v: number, a: number, b: number, fa: number, fb: number): number => fa + (fb - fa) * smoothstep(a, b, v);

/**
 * The body grid's cell size by axis, m: finest over the face (x > 3.2), fine over the frill and neck (x > 1.85, which
 * also takes the forefeet), the hind feet and every foot's height (y < 0.3), coarser along the barrel and the tail and
 * over the frill's upper half and the back (y > 2.3). `k` scales it (tests: coarse).
 */
export function heroSpacing(k = 1): GridSpacing {
  return {
    x: (v) => k * (v > 3.2 ? 0.03 : v > 1.85 ? 0.036 : lerpStep(v, -2.6, -1.0, 0.1, 0.076)),
    y: (v) => k * (v < 0.3 ? 0.032 : v < 0.75 ? 0.05 : v < 2.3 ? 0.042 : 0.046),
    z: (v) => k * (Math.abs(v) < 0.62 ? 0.037 : 0.046),
  };
}

/** The leg rule (LOD0's): bone and weight by side and limb, the limb coordinate along the lofted limb's path. */
function limbRig(p: THREE.Vector3, hind: boolean, out: RigVertex): number {
  const side = p.z >= 0 ? 1 : -1;
  const s = limbCoord(p, hind ? HIND_S : FORE_S);
  out.bone = hind ? (side > 0 ? BONE.legHR : BONE.legHL) : side > 0 ? BONE.legFR : BONE.legFL;
  out.w = 0.35 + 0.65 * smoothstep(0, 0.5, s);
  out.limb = s;
  return s;
}

/** Build the close-up tier: the sculpted body, the lower jaw, the keratin (horn sheaths, beak) and the hooves. */
export function buildTriceratopsHero(k = 1): BuiltLod & { samples: number } {
  const mesh = new RigMesh();
  let samples = 0;
  const body = meshSculpt(triceratopsHeroField(), [-3.85, -0.03, -1.5], [4.95, 3.45, 1.5], heroSpacing(k));
  samples += body.samples;
  mesh.addMesh(
    body.positions,
    body.normals,
    body.index,
    (info, out) => {
      const tag = info.u;
      const p = info.p;
      const side = p.z >= 0 ? 1 : -1;
      out.skin = SKIN;
      if (tag === T.hind || tag === T.fore) {
        const s = limbRig(p, tag === T.hind, out);
        // The lofted limb's colour: back to belly by the normal, darker at the root and inside.
        const top = smoothstep(0.9, 0.2, s);
        let c = mixRGB(BACK, BELLY, 0.2 + 0.25 * smoothstep(0.2, -0.6, info.n.y));
        c = scaleRGB(c, 0.85 + 0.3 * mottle(p, 0.2, 11));
        const inner = smoothstep(0.2, -0.6, info.n.z * side);
        c = scaleRGB(c, (1 - 0.3 * top) * (1 - 0.25 * inner));
        // The limb's top wears the body's colours, so the skin does not change colour where the leg joins.
        const rootBlend = smoothstep(1.1, 0.35, s);
        if (rootBlend > 0) c = mixRGB(c, bodyColour(p, info.n, SECTION.at(p.x, 3), spineY(p.x)), rootBlend);
        if (p.y < 0.05 && info.n.y < -0.4) c = SOLE;
        out.color = clampAlbedo(c);
        return;
      }
      const x = p.x;
      if (tag === T.frill || tag === T.eye) {
        out.bone = BONE.head;
        out.w = 1;
      } else if (x < 0) chainWeight(-x, BONE.root, SPINE_JOINTS_TAIL.map((j) => ({ ...j, at: -j.at })), out);
      else chainWeight(x, BONE.root, SPINE_JOINTS_FRONT, out);
      // Flank skin over the thigh and the upper arm moves a little with the limb (the limb's own skin starts at 0.35).
      if (tag === T.body && p.y < 2.6) {
        const rh = segDist(p, [TRICERATOPS_HIP[0], TRICERATOPS_HIP[1], TRICERATOPS_HIP[2] * side], [TRICERATOPS_KNEE[0], TRICERATOPS_KNEE[1], TRICERATOPS_KNEE[2] * side]);
        const rf = segDist(p, [TRICERATOPS_SHOULDER[0], TRICERATOPS_SHOULDER[1], TRICERATOPS_SHOULDER[2] * side], [TRICERATOPS_ELBOW[0], TRICERATOPS_ELBOW[1], TRICERATOPS_ELBOW[2] * side]);
        const wh = 0.3 * smoothstep(0.85, 0.5, rh);
        const wf = 0.3 * smoothstep(0.55, 0.3, rf);
        if (Math.max(wh, wf) > 0.01) {
          out.bone = wh >= wf ? (side > 0 ? BONE.legHR : BONE.legHL) : side > 0 ? BONE.legFR : BONE.legFL;
          out.w = Math.max(wh, wf);
          out.limb = 0;
        }
      }
      const sy = spineY(clampX(x, -3.7, 4.8));
      if (tag === T.eye) {
        // The iris, the round pupil where the eye looks out (sideways and a little forward).
        const look = Math.abs(info.n.z) * 0.92 + info.n.x * 0.38;
        out.color = clampAlbedo(mixRGB(EYE_IRIS, EYE_DARK, smoothstep(0.82, 0.9, look)));
        out.skin = 0;
        return;
      }
      if (tag === T.frill) {
        const [u, v] = frillUnbend(p);
        const front = info.n.x * FRILL_N[0] + info.n.y * FRILL_N[1] >= 0;
        out.color = clampAlbedo(frillColour(p, u, v, front));
        return;
      }
      let c = bodyColour(p, info.n, tag === T.skull ? 0.5 : SECTION.at(clampX(x, -3.72, 4.8), 3), sy);
      // The epijugal's skin darkens toward its keratin cap.
      if (tag === T.skull && x < 3.45 && Math.abs(p.z) > 0.48 && p.y < 1.56) c = mixRGB(c, scaleRGB(BACK, 0.75), 0.85 * smoothstep(1.56, 1.42, p.y));
      if (tag === T.skull || x > 3.1) {
        const sx = clampX(x, SKULL_X0, SKULL_X1);
        const lip = SKULL.at(sx, 2);
        // A dark mouth line; the palate is mouth lining.
        c = mixRGB(c, LIP, 0.5 * smoothstep(lip + 0.045, lip + 0.012, p.y) * smoothstep(3.6, 3.8, x));
        // (Blended, not switched: a hard switch at the lip's edge showed from the side as a stepped line of flecks.)
        const jw = JAW.at(clampX(x, JAW_X0, JAW_X1), 3);
        const m = smoothstep(-0.35, -0.7, info.n.y) * smoothstep(lip + 0.06, lip + 0.03, p.y) * smoothstep(jw - 0.02, jw - 0.08, Math.abs(p.z)) * smoothstep(3.6, 3.7, x);
        if (m > 0) {
          c = mixRGB(c, MOUTH, m);
          out.skin = SKIN * (1 - m);
        }
      }
      out.color = clampAlbedo(c);
    },
    body.tags,
  );

  // The lower jaw: on the jaw bone forward of the pivot (LOD0's rule), the rear on the head.
  const jawRig = (x: number, out: RigVertex): void => {
    out.bone = BONE.jaw;
    out.w = smoothstep(JAW_X, JAW_X + 0.25, x);
  };
  const jaw = meshSculpt(triceratopsJawField(), [3.15, 0.95, -0.45], [4.88, 1.58, 0.45], 0.028 * k);
  samples += jaw.samples;
  mesh.addMesh(
    jaw.positions,
    jaw.normals,
    jaw.index,
    (info, out) => {
      const p = info.p;
      const x = p.x;
      jawRig(x, out);
      const xj = clampX(x, JAW_X0, JAW_X1);
      const w = JAW.at(xj, 3);
      const top = JAW.at(xj, 1);
      const lip = SKULL.at(clampX(x, SKULL_X0, SKULL_X1), 2);
      // Skin, the dark lip band above the lip line, the mouth lining inside the rami: blended, not switched (a hard
      // switch follows the mesh's rows and showed from the side as a stepped mouth line).
      const inside = smoothstep(w - 0.015, w - 0.045, Math.abs(p.z)) * smoothstep(top - 0.065, top - 0.035, p.y);
      const lipBand = smoothstep(lip - 0.035, lip - 0.005, p.y);
      let c: RGB = scaleRGB(bodyColour(p, info.n, 0.5, spineY(clampX(x, -3.7, 4.8))), 0.85);
      c = mixRGB(c, LIP, lipBand);
      c = mixRGB(c, MOUTH, inside);
      if (info.u === T.tongue) c = scaleRGB(MOUTH, 1.3);
      out.color = clampAlbedo(c);
      out.skin = info.u === T.tongue ? 0 : SKIN * (1 - inside);
    },
    jaw.tags,
  );

  // The keratin: the horn sheaths and the rostral, rigid on the head.
  const ker = meshSculpt(triceratopsKeratinField(), [3.05, 1.0, -0.75], [4.98, 2.86, 0.75], 0.025 * k);
  samples += ker.samples;
  mesh.addMesh(
    ker.positions,
    ker.normals,
    ker.index,
    (info, out) => {
      const p = info.p;
      out.bone = BONE.head;
      out.w = 1;
      out.skin = KERATIN;
      // Along the horn: the brow horns by x, the nasal horn by height, the epijugals' caps by their drop.
      const u = p.x < 3.4 ? 0.9 + 0.1 * smoothstep(1.34, 1.28, p.y) : Math.abs(p.z) < 0.12 ? smoothstep(1.75, 2.06, p.y) : smoothstep(3.5, 4.78, p.x);
      out.color = clampAlbedo(hornColour(u, p));
    },
    ker.tags,
  );

  // The eyes, on the head: the iris, the round pupil where the eye looks out (sideways and a little forward).
  const eye = meshSculpt(triceratopsEyeField(), [3.48, 1.7, -0.52], [3.68, 1.9, 0.52], 0.009 * k);
  samples += eye.samples;
  mesh.addMesh(
    eye.positions,
    eye.normals,
    eye.index,
    (info, out) => {
      out.bone = BONE.head;
      out.w = 1;
      const look = Math.abs(info.n.z) * 0.92 + info.n.x * 0.38;
      out.color = clampAlbedo(mixRGB(EYE_IRIS, EYE_DARK, smoothstep(0.78, 0.86, look)));
      out.skin = 0;
    },
    eye.tags,
  );

  // The upper beak: the rostral's sheath, on the head.
  const ros = meshSculpt(triceratopsRostralField(), [4.2, 0.98, -0.28], [4.92, 1.95, 0.28], 0.018 * k);
  samples += ros.samples;
  mesh.addMesh(
    ros.positions,
    ros.normals,
    ros.index,
    (info, out) => {
      out.bone = BONE.head;
      out.w = 1;
      out.color = clampAlbedo(scaleRGB(BEAK, 1.25 + 0.3 * mottle(info.p, 0.05, 23)));
      out.skin = KERATIN;
    },
    ros.tags,
  );

  // The lower beak: the predentary's sheath, on the jaw.
  const pre = meshSculpt(triceratopsPredentaryField(), [4.2, 0.98, -0.25], [4.86, 1.5, 0.25], 0.018 * k);
  samples += pre.samples;
  mesh.addMesh(
    pre.positions,
    pre.normals,
    pre.index,
    (info, out) => {
      jawRig(info.p.x, out);
      out.color = clampAlbedo(scaleRGB(BEAK, 1.25 + 0.3 * mottle(info.p, 0.05, 29)));
      out.skin = KERATIN;
    },
    pre.tags,
  );

  // The hooves, on the legs.
  const hoof = meshSculpt(triceratopsHoofField(), [-0.25, -0.03, -1.25], [2.6, 0.12, 1.25], 0.02 * k);
  samples += hoof.samples;
  mesh.addMesh(
    hoof.positions,
    hoof.normals,
    hoof.index,
    (info, out) => {
      limbRig(info.p, info.p.x < 1.0, out);
      out.color = clampAlbedo(scaleRGB(HOOF, 0.85 + 0.35 * smoothstep(0.0, 0.08, info.p.y)));
      out.skin = KERATIN;
    },
    hoof.tags,
  );

  return { geometry: mesh.build(), triangles: mesh.triangles, samples };
}
