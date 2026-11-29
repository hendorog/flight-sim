// Alamosaurus sanjuanensis, close-up tier ("hero"): a sculpted skin (sculpt.ts) for the nearest animal or two, so a
// pilot who lands beside the herd looks up at an animal rather than a lofted tube: the small, deep titanosaur head
// with its eye in the orbit under a brow, the nasal arch, the nostrils low at the front of the snout, a lipped mouth
// line; the long neck's muscle and skin folds and the ridge of its cervical ribs; the barrel body with osteoderms
// scattered over the back; the columnar, elephantine limbs; the hind feet's sickle claws (digits I-III) and the
// forefeet's horseshoe of metacarpals (no fingers: titanosaurs had lost them).
//
// It is the same animal as the lofted tiers (alamosaurus.ts): the same spine, sections, limbs and pivots, and its
// vertices carry the same rig attributes (bone, weight, limb coordinate) by the same rules, so the sauropod pose
// animates it unchanged and the switch to LOD0 does not move the silhouette. The 26 m body is meshed on a grid that
// is coarse over the tail, trunk and neck and fine at the head and the feet, the parts seen from close by.

import * as THREE from 'three';
import { chainWeight, clampAlbedo, mixRGB, mottle, Profile, RigMesh, RigPath, scaleRGB, smoothstep, valueNoise, type BuiltLod, type RGB, type RigVertex, type Vec3 } from '../rig';
import { chain, ellipsoid, loftX, meshSculpt, roundCone, Sculpt, type GridSpacing, type SdfPrim, type V3 } from '../sculpt';
import { BONE } from '../types';
import { BACK, BELLY, bodyColour, FORE, FORE_R, HIND, HIND_R, PAD, SECTION, SPINE, SPINE_JOINTS_FRONT, SPINE_JOINTS_TAIL, spineAt } from './alamosaurus';

const T = { body: 1, head: 2, eye: 3, hind: 4, fore: 5, foot: 6, claw: 7, scute: 8, jaw: 9 } as const;

// ------------------------------------------------------------------------------------------------- spine loft

/**
 * The spine sampled by arc length: centre, unit tangent and the section there (half-width, half-top, half-bottom,
 * exponent from SECTION at the centre's x), every SPINE_DS m. The lofted tiers' sections are perpendicular to the
 * spine (loftSpec), which matters on the neck (raised ~30 deg), so the sculpt lofts along the spine too.
 */
const SPINE_DS = 0.01;
const spineTable = (() => {
  const path = new RigPath(SPINE);
  const n = Math.ceil(path.length / SPINE_DS) + 1;
  const cx = new Float64Array(n);
  const cy = new Float64Array(n);
  const tx = new Float64Array(n);
  const ty = new Float64Array(n);
  const sec = new Float64Array(n * 4);
  const p = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    path.at(Math.min(1, (i * SPINE_DS) / path.length), p);
    cx[i] = p.x;
    cy[i] = p.y;
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1);
    const b = Math.min(n - 1, i + 1);
    const dx = cx[b] - cx[a];
    const dy = cy[b] - cy[a];
    const l = Math.hypot(dx, dy) || 1;
    tx[i] = dx / l;
    ty[i] = dy / l;
    for (let c = 0; c < 4; c++) sec[i * 4 + c] = SECTION.at(cx[i], c + 1);
  }
  return { n, cx, cy, tx, ty, sec, length: (n - 1) * SPINE_DS };
})();

/** Arc length (m) of the spine point nearest (x, y): from the station x, then three Newton steps along the tangent. */
function spineS(x: number, y: number): number {
  const S = spineTable;
  // Initial guess: the sample whose x is nearest (the spine is monotone in x).
  let lo = 0;
  let hi = S.n - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (S.cx[m] < x) lo = m;
    else hi = m;
  }
  let s = lo * SPINE_DS;
  for (let it = 0; it < 3; it++) {
    const f = Math.min(S.n - 1.001, Math.max(0, s / SPINE_DS));
    const i = Math.floor(f);
    const t = f - i;
    const px = S.cx[i] + (S.cx[i + 1] - S.cx[i]) * t;
    const py = S.cy[i] + (S.cy[i + 1] - S.cy[i]) * t;
    s += (x - px) * S.tx[i] + (y - py) * S.ty[i];
    s = Math.min(S.length, Math.max(0, s));
  }
  return s;
}

interface SpineFrame {
  cx: number;
  cy: number;
  tx: number;
  ty: number;
  w: number;
  top: number;
  bot: number;
  e: number;
}
const newFrame = (): SpineFrame => ({ cx: 0, cy: 0, tx: 1, ty: 0, w: 0, top: 0, bot: 0, e: 2 });
function frameAt(s: number, out: SpineFrame): SpineFrame {
  const S = spineTable;
  const f = Math.min(S.n - 1.001, Math.max(0, s / SPINE_DS));
  const i = Math.floor(f);
  const t = f - i;
  const L = (a: Float64Array, st: number, o: number): number => a[i * st + o] + (a[(i + 1) * st + o] - a[i * st + o]) * t;
  out.cx = L(S.cx, 1, 0);
  out.cy = L(S.cy, 1, 0);
  out.tx = L(S.tx, 1, 0);
  out.ty = L(S.ty, 1, 0);
  out.w = L(S.sec, 4, 0);
  out.top = L(S.sec, 4, 1);
  out.bot = L(S.sec, 4, 2);
  out.e = L(S.sec, 4, 3);
  return out;
}

const stFrame = newFrame();
/** The spine station (x of the nearest spine point) and the spine's height there, for a body point. */
function station(x: number, y: number): { x: number; y: number } {
  const f = frameAt(spineS(x, y), stFrame);
  return { x: f.cx, y: f.cy };
}

/** Superellipse section distance (as sculpt.ts loftX): z across, u up the section, half-sizes w / top / bot. */
function sectionDist(z: number, u: number, w: number, top: number, bot: number, e: number): number {
  const ry = u > 0 ? top : bot;
  const px = z / w;
  const py = u / ry;
  const f = (Math.abs(px) ** e + Math.abs(py) ** e) ** (1 / e);
  const L = Math.sqrt(z * z + u * u);
  return f < 1e-9 ? -Math.min(w, ry) : ((f - 1) * L) / f;
}

/** The trunk, tail and neck: SECTION swept along the spine from the tail tip to station xMax (the head is its own shape). */
function spineLoft(xMax: number, tag: number): SdfPrim {
  const sMax = spineS(xMax, spineAt(xMax).y);
  const fr = newFrame();
  return {
    d(x, y, z) {
      const s = Math.min(sMax, spineS(x, y));
      frameAt(s, fr);
      const dx = x - fr.cx;
      const dy = y - fr.cy;
      const along = dx * fr.tx + dy * fr.ty;
      const u = -dx * fr.ty + dy * fr.tx;
      const d2 = sectionDist(z, u, fr.w, fr.top, fr.bot, fr.e);
      // Past either end: a rounded close (the tail tip; the neck's end is buried in the head).
      const out = s <= 0 ? Math.max(0, -along) : s >= sMax ? Math.max(0, along) : 0;
      if (out === 0) return d2;
      return d2 > 0 ? Math.hypot(d2, out) : Math.max(d2, out);
    },
    lo: [-12.6, 0.8, -1.6],
    hi: [xMax + 0.3, 10.0, 1.6],
    k: 0,
    op: 'add',
    tag,
  };
}

// ------------------------------------------------------------------------------------------------- head

// The head (the lofted tiers' x 12.3-13.5), drawn on a titanosaur skull (Tapuiasaurus, Sarmientosaurus): deep at
// the orbits, a nasal arch just ahead of them, a long, blunt, slightly squared snout. Upper head: station x, top,
// lower edge (the mouth line forward of its corner at ~12.8; behind it, the cheek down to the jaw's angle),
// half-width, section exponent.
const HEAD = new Profile([
  [12.15, 9.7, 9.27, 0.2, 2.2],
  [12.45, 9.85, 9.3, 0.23, 2.3],
  [12.7, 9.92, 9.35, 0.245, 2.4],
  [12.85, 9.95, 9.43, 0.235, 2.5],
  [13.05, 9.89, 9.43, 0.205, 2.6],
  [13.25, 9.78, 9.42, 0.18, 2.7],
  [13.42, 9.66, 9.42, 0.16, 2.6],
]);
// Lower jaw: station x, top (inside the upper head), bottom, half-width (a little inside the upper lip, so the lip
// overhangs it).
const JAW = new Profile([
  [12.7, 9.5, 9.33, 0.19],
  [12.9, 9.49, 9.33, 0.175],
  [13.1, 9.48, 9.32, 0.155],
  [13.3, 9.47, 9.31, 0.13],
  [13.42, 9.47, 9.33, 0.11],
]);
const HEAD_X0 = 12.15;
const HEAD_X1 = 13.42;

const clampX = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const mirrorZ = (p: V3, s: number): V3 => [p[0], p[1], p[2] * s];

function headPrims(): SdfPrim[] {
  const out: SdfPrim[] = [];
  out.push(
    loftX(
      HEAD_X0,
      HEAD_X1,
      (x) => {
        const top = HEAD.at(x, 1);
        const lip = HEAD.at(x, 2);
        const cy = lip + 0.45 * (top - lip);
        return [cy, HEAD.at(x, 3), top - cy, cy - lip, HEAD.at(x, 4)];
      },
      [12.0, 9.2, -0.3],
      [13.5, 10.0, 0.3],
      T.head,
      0.16,
    ),
  );
  // The blunt snout tip.
  out.push(ellipsoid([13.38, 9.545, 0], [0.12, 0.125, 0.155], T.head, 0.06));
  // The lower jaw, with a rounded chin.
  out.push(
    loftX(
      12.7,
      13.42,
      (x) => {
        const top = JAW.at(x, 1);
        const bot = JAW.at(x, 2);
        const cy = top - 0.4 * (top - bot);
        return [cy, JAW.at(x, 3), top - cy, cy - bot, 2.4];
      },
      [12.6, 9.25, -0.25],
      [13.5, 9.55, 0.25],
      T.jaw,
      0.025,
    ),
  );
  out.push(ellipsoid([13.38, 9.39, 0], [0.075, 0.07, 0.108], T.jaw, 0.03));
  // The nasal arch: titanosaurs' bony nares rise into a low dome between and ahead of the orbits.
  out.push(ellipsoid([12.9, 9.91, 0], [0.17, 0.06, 0.12], T.head, 0.08));
  for (const s of [1, -1]) {
    const m = (p: V3): V3 => mirrorZ(p, s);
    // Jaw muscles bulging behind the orbit, over the cheek.
    out.push(ellipsoid(m([12.42, 9.58, 0.15]), [0.15, 0.14, 0.08], T.head, 0.08));
    // The brow over the eye.
    out.push(ellipsoid(m([12.68, 9.835, 0.19]), [0.1, 0.028, 0.06], T.head, 0.04));
    // The orbit, carved, then the eye in it (well to the side: sauropods looked out sideways).
    out.push(ellipsoid(m([12.68, 9.76, 0.275]), [0.07, 0.052, 0.06], T.head, 0.025, 'sub'));
    out.push(ellipsoid(m([12.685, 9.755, 0.196]), [0.043, 0.041, 0.043], T.eye, 0));
    // The fleshy nostril, low at the front of the snout (Witmer 2001).
    out.push(ellipsoid(m([13.44, 9.6, 0.095]), [0.035, 0.022, 0.028], T.head, 0.015, 'sub'));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------- limbs

const hindPath = new RigPath(HIND);
const forePath = new RigPath(FORE);

/** Round cones along a limb path's control points, with its radius profile (mean of the two radii). */
function limbChain(pts: readonly Vec3[], path: RigPath, R: Profile, s: number, tag: number, upTo: number): SdfPrim[] {
  const P: V3[] = [];
  const r: number[] = [];
  for (let i = 0; i <= upTo; i++) {
    const t = path.distanceTo(pts[i]) / path.length;
    P.push(mirrorZ(pts[i], s));
    r.push(0.5 * (R.at(t, 1) + R.at(t, 2)));
  }
  return chain(P, r, tag, 0.3, 0.12);
}

/** Cut everything below the ground plane (flat soles with a rounded rim). */
const groundCut = (x0: number, x1: number, z0: number, z1: number, tag: number): SdfPrim => ({
  d: (_x, y) => y,
  lo: [x0, -1, z0],
  hi: [x1, 0, z1],
  k: 0.035,
  op: 'sub',
  tag,
});

/**
 * The hind claws (keratin sheaths over the unguals): each its own closed surface on a fine grid, set into the toe
 * (the body grid is too coarse for them). Filled by limbs().
 */
const claws: SdfPrim[][] = [];

/** One side's legs and feet (s = +1 right, -1 left). */
function limbs(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  const out: SdfPrim[] = [];
  // Hind limb: thigh, knee, shank to the ankle (HIND[4]); the big thigh muscles over the hip.
  out.push(...limbChain(HIND, hindPath, HIND_R, s, T.hind, 4));
  out.push(ellipsoid(m([-0.55, 3.25, 1.02]), [0.68, 0.95, 0.5], T.hind, 0.35));
  out.push(ellipsoid(m([-0.95, 3.5, 0.9]), [0.6, 0.7, 0.45], T.hind, 0.3));
  // The hind foot: an elephantine column flaring to a broad oval sole, the heel pad behind; digits I-III end in
  // sickle claws pointing forward and out, IV-V in blunt nubs.
  out.push(roundCone(m([-0.5, 0.6, 1.0]), m([-0.45, 0.16, 1.0]), 0.29, 0.37, T.foot, 0.15));
  out.push(ellipsoid(m([-0.4, 0.13, 1.0]), [0.45, 0.15, 0.39], T.foot, 0.2));
  out.push(ellipsoid(m([-0.72, 0.13, 1.0]), [0.2, 0.14, 0.3], T.foot, 0.12));
  const digits: [number, number, number, number, number][] = [
    // z offset (+ = lateral), forward x of the base, claw length, base radius, outward turn (rad)
    [-0.24, -0.08, 0.24, 0.065, 0.32],
    [-0.1, -0.04, 0.19, 0.055, 0.38],
    [0.05, -0.06, 0.14, 0.045, 0.44],
  ];
  for (const [dz, bx, len, r0, turn] of digits) {
    const base: V3 = [bx, 0.14, 1.0 + dz];
    // The toe's fleshy front over the claw's base.
    out.push(ellipsoid(m([base[0] - 0.02, 0.12, base[2]]), [0.11, 0.1, 0.075], T.foot, 0.06));
    const c = Math.cos(turn);
    const sn = Math.sin(turn);
    const at = (f: number, y: number): V3 => m([base[0] + c * len * f, y, base[2] + sn * len * f]);
    claws.push(chain([at(0, 0.13), at(0.45, 0.11), at(0.8, 0.075), at(1, 0.035)], [r0, r0 * 0.75, r0 * 0.45, 0.012], T.claw, 0, 0.012));
  }
  for (const [dz, bx] of [
    [0.2, -0.12],
    [0.31, -0.24],
  ]) {
    out.push(ellipsoid(m([bx, 0.1, 1.0 + dz]), [0.1, 0.09, 0.08], T.foot, 0.07));
  }
  out.push(groundCut(-1.3, 0.4, s > 0 ? 0.4 : -1.7, s > 0 ? 1.7 : -0.4, T.foot));

  // Fore limb: upper arm, elbow, forearm to the wrist (FORE[4]); the shoulder muscles over it.
  out.push(...limbChain(FORE, forePath, FORE_R, s, T.fore, 4));
  out.push(ellipsoid(m([3.35, 3.7, 0.95]), [0.6, 0.75, 0.42], T.fore, 0.3));
  // The forefoot: the metacarpals stand in a vertical horseshoe, open behind, with no fingers. A column a little
  // wider than the wrist, a hollow up its back, the five metacarpals as low ridges round its front.
  out.push(roundCone(m([3.25, 0.62, 0.95]), m([3.28, 0.1, 0.95]), 0.24, 0.29, T.foot, 0.1));
  for (let i = 0; i < 5; i++) {
    const a = (-0.42 + (i / 4) * 0.84) * Math.PI;
    const r = 0.275;
    out.push(ellipsoid(m([3.28 + r * Math.cos(a), 0.24, 0.95 + r * Math.sin(a)]), [0.075, 0.28, 0.075], T.foot, 0.035));
  }
  out.push(ellipsoid(m([2.96, 0.32, 0.95]), [0.11, 0.36, 0.12], T.foot, 0.06, 'sub'));
  out.push(groundCut(2.5, 4.0, s > 0 ? 0.4 : -1.6, s > 0 ? 1.6 : -0.4, T.foot));
  return out;
}

// ------------------------------------------------------------------------------------------------- osteoderms

/** Titanosaur osteoderms: scattered bony plates on the back and upper flanks (a few dozen). */
function osteoderms(): SdfPrim[] {
  const out: SdfPrim[] = [];
  const fr = newFrame();
  for (let i = 0; i < 46; i++) {
    const x = -4.2 + 8.2 * valueNoise(i * 3.1, 1.7, 0.3, 61);
    const a = (0.18 + 0.36 * valueNoise(i * 2.3, 4.1, 0.9, 62)) * Math.PI; // from the top toward the side
    const side = i % 2 === 0 ? 1 : -1;
    const r = 0.07 + 0.06 * valueNoise(i * 1.3, 2.9, 5.1, 63);
    frameAt(spineS(x, spineAt(x).y), fr);
    const ex = 2 / fr.e;
    const sz = Math.sin(a);
    const cu = Math.cos(a);
    const zz = fr.w * Math.sign(sz) * Math.abs(sz) ** ex;
    const uu = fr.top * Math.sign(cu) * Math.abs(cu) ** ex;
    // Sunk into the skin so a low boss shows (about 0.4 r high).
    const inset = 0.6 * r;
    const cx = fr.cx - (uu - inset * cu) * fr.ty;
    const cy = fr.cy + (uu - inset * cu) * fr.tx;
    out.push(ellipsoid([cx, cy, side * (zz - inset * sz)], [r * 1.3, r, r], T.scute, 0.04));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------- relief

const relFrame = newFrame();
/** Skin relief at the mesh scale: the neck's folds and cervical-rib ridge, wrinkles round the ankles and wrists. */
function relief(x: number, y: number, z: number, tag: number): number {
  if (tag === T.body && x > 4.6 && x < 12.4) {
    const f = frameAt(spineS(x, y), relFrame);
    const u = -(x - f.cx) * f.ty + (y - f.cy) * f.tx;
    // Transverse folds round the underside and sides; the long cervical ribs as a soft ridge low on each side.
    const under = smoothstep(0.3 * f.top, -0.6 * f.bot, u);
    const fold = Math.sin(f.cx * 17 + 4 * valueNoise(x * 1.2, y * 1.2, z * 2.5, 5)) * (0.5 + 0.5 * valueNoise(x * 0.8, y * 0.8, z * 2, 6));
    const ridge = Math.exp(-(((u + 0.55 * f.bot) / (0.18 * f.bot)) ** 2)) * smoothstep(0.3 * f.w, 0.7 * f.w, Math.abs(z));
    return (-0.005 * under * fold - 0.009 * ridge) * smoothstep(4.6, 5.4, f.cx) * smoothstep(12.4, 11.8, f.cx);
  }
  if (tag === T.hind || tag === T.fore || tag === T.foot) {
    // Elephantine horizontal wrinkles over the ankle and wrist (on the fine grid near the ground; finer creases are
    // the material's).
    const a = smoothstep(0.62, 0.42, y) * smoothstep(0.1, 0.28, y) * (0.4 + 0.6 * valueNoise(x * 6, y * 3, z * 6, 8));
    return -0.0045 * a * Math.sin(y * 52 + 3.5 * valueNoise(x * 5, y * 2.5, z * 5, 7));
  }
  return 0;
}

let field: Sculpt | null = null;

/** The whole field: trunk, tail and neck along the spine, the head, the limbs and feet, the osteoderms. */
export function alamosaurusHeroField(): Sculpt {
  if (field) return field;
  const prims: SdfPrim[] = [spineLoft(12.55, T.body)];
  prims.push(...headPrims());
  prims.push(...limbs(1), ...limbs(-1));
  prims.push(...osteoderms());
  field = new Sculpt(prims, relief);
  return field;
}

// ------------------------------------------------------------------------------------------------- attributes

/** Arc length along a limb path of the sample nearest p (|z|: the right-side path serves both sides). */
function limbCoord(path: RigPath, p: THREE.Vector3): number {
  const q = new THREE.Vector3();
  let best = Infinity;
  let s = 0;
  for (let i = 0; i <= 120; i++) {
    path.at(i / 120, q);
    const d = (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (Math.abs(p.z) - q.z) ** 2;
    if (d < best) {
      best = d;
      s = (i / 120) * path.length;
    }
  }
  return s;
}

/** Distance from p (|z|) to the segment a-b. */
function segDist(p: THREE.Vector3, a: Vec3, b: Vec3): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const pz = Math.abs(p.z);
  const t = Math.min(1, Math.max(0, ((p.x - a[0]) * abx + (p.y - a[1]) * aby + (pz - a[2]) * abz) / (abx * abx + aby * aby + abz * abz)));
  return Math.hypot(p.x - a[0] - abx * t, p.y - a[1] - aby * t, pz - a[2] - abz * t);
}

const LIMB_SKIN = 0.02;
/** Scale size on the body, neck and head by station x: larger on the back, finer on the belly, the neck and the face. */
const bodySkin = (x: number, n: THREE.Vector3): number =>
  (0.016 + 0.009 * smoothstep(-0.5, 0.5, n.y)) * (1 - 0.2 * smoothstep(4.0, 5.2, x)) * (1 - 0.38 * smoothstep(11.8, 12.5, x));

const EYE: RGB = [0.02, 0.018, 0.015];
const IRIS: RGB = [0.06, 0.045, 0.02];
const LIP: RGB = [0.035, 0.03, 0.025];
const CLAW: RGB = [0.05, 0.044, 0.036];
const SCUTE: RGB = [0.04, 0.035, 0.028];

/**
 * The body grid's cell size by axis, m: fine at the head (x > 12.1, y > 9.2) and at the feet (y < 0.62, and the
 * feet's x and z bands), coarse along the tail. `k` scales it (tests can use a coarse build).
 */
export function alamosaurusHeroSpacing(k = 1): GridSpacing {
  const lerp = (v: number, a: number, b: number, fa: number, fb: number): number => fa + (fb - fa) * smoothstep(a, b, v);
  /** 1 inside [a, b], easing to 0 over r outside (the cell size changes gradually: an abrupt change leaves a crease). */
  const band = (v: number, a: number, b: number, r: number): number => smoothstep(a - r, a, v) * smoothstep(b + r, b, v);
  const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
  return {
    x: (v) => {
      let h = v < -2 ? lerp(v, -11, -2.5, 0.17, 0.11) : v > 4.4 ? lerp(v, 4.4, 6, 0.11, 0.09) : 0.11;
      h = mix(h, 0.055, Math.max(band(v, -1.0, 0.12, 0.35), band(v, 2.92, 3.66, 0.35)));
      return k * mix(h, 0.021, smoothstep(11.7, 12.1, v));
    },
    y: (v) => k * mix(mix(0.11, 0.024, smoothstep(1.15, 0.62, v)), 0.021, smoothstep(8.8, 9.2, v)),
    z: (v) => {
      const a = Math.abs(v);
      return k * mix(mix(0.09, 0.055, band(a, 0.58, 1.42, 0.12)), 0.034, smoothstep(0.42, 0.3, a));
    },
  };
}

/** Build the close-up tier. */
export function buildAlamosaurusHero(k = 1): BuiltLod & { samples: number } {
  const mesh = new RigMesh();
  const body = meshSculpt(alamosaurusHeroField(), [-12.62, -0.03, -1.68], [13.56, 10.06, 1.68], alamosaurusHeroSpacing(k));
  let samples = body.samples;
  /** The lofted limb's colour at p (alamosaurus.ts), with s its limb coordinate on a path of length len. */
  const limbColour = (p: THREE.Vector3, n: THREE.Vector3, s: number, len: number, side: number): RGB => {
    const u = s / len;
    let c = mixRGB(BACK, BELLY, 0.2 + 0.25 * smoothstep(0.2, -0.6, n.y));
    c = scaleRGB(c, 0.85 + 0.3 * mottle(p, 0.25, 11));
    if (u > 0.9) c = mixRGB(c, PAD, smoothstep(0.9, 0.97, u));
    const inner = smoothstep(0.2, -0.6, n.z * side);
    // The foot a little darker; the sole a pale, worn pad.
    c = scaleRGB(c, (1 - 0.25 * inner) * (1 - 0.1 * smoothstep(0.7, 0.4, p.y)));
    return mixRGB(c, scaleRGB(PAD, 1.5), smoothstep(0.06, 0.015, p.y) * smoothstep(-0.3, -0.8, n.y));
  };
  /**
   * How much of the body's skin (colour, scale size) a point near a limb wears, 0 = the limb's: a smooth function of
   * position, never of the region tag, so the skin does not change where the sculpt's limb and body meet (a step in
   * the scale size between neighbouring vertices distorts the cells into a dotted seam). The body's below ~2.4 m
   * nowhere, above ~3.4 m everywhere, and everywhere away from the limbs' columns.
   */
  const bodyness = (p: THREE.Vector3): { t: number; hind: boolean } => {
    const pz = Math.abs(p.z);
    const rh = Math.hypot(p.x + 0.45, pz - 1.0);
    const rf = Math.hypot(p.x - 3.2, pz - 0.95);
    const hind = rh < rf;
    const near = smoothstep(1.7, 0.95, hind ? rh : rf);
    return { t: Math.max(smoothstep(2.3, 3.5, p.y), 1 - near), hind };
  };

  const attr = (info: { p: THREE.Vector3; n: THREE.Vector3; u: number }, out: RigVertex): void => {
    const tag = info.u;
    const p = info.p;
    const n = info.n;
    const side = p.z >= 0 ? 1 : -1;
    const limbTag = tag === T.hind || tag === T.fore || tag === T.foot || tag === T.claw;
    const head = tag === T.head || tag === T.eye || tag === T.jaw;
    const B = bodyness(p);
    const st = head ? { x: clampX(p.x, 12.0, 13.5), y: spineAt(clampX(p.x, 12.0, 13.5)).y } : station(p.x, p.y);
    // The body's colour and scale size where it is worn.
    const bodyC = (): RGB => bodyColour(p, n, st.x, SECTION.at(st.x, 3), st.y);
    if (limbTag) {
      const hind = tag === T.hind || ((tag === T.foot || tag === T.claw) && p.x < 1.6);
      const path = hind ? hindPath : forePath;
      const s = limbCoord(path, p);
      out.bone = hind ? (side > 0 ? BONE.legHR : BONE.legHL) : side > 0 ? BONE.legFR : BONE.legFL;
      // The top of the limb is buried in the body: blend into the parent so the skin stretches (alamosaurus.ts).
      out.w = 0.35 + 0.65 * smoothstep(0, 0.8, s);
      out.limb = s;
      if (tag === T.claw) {
        out.color = clampAlbedo(scaleRGB(CLAW, 0.85 + 0.4 * smoothstep(0.03, 0.13, p.y)));
        out.skin = 0.003;
        return;
      }
      const lc = limbColour(p, n, s, path.length, side);
      out.color = clampAlbedo(B.t > 0 ? mixRGB(lc, bodyC(), B.t) : lc);
      const sole = smoothstep(0.06, 0.015, p.y) * smoothstep(-0.3, -0.8, n.y);
      out.skin = LIMB_SKIN - 0.009 * sole + (bodySkin(st.x, n) - LIMB_SKIN) * B.t;
      return;
    }
    const x = st.x;
    if (x < 0) chainWeight(-x, BONE.root, SPINE_JOINTS_TAIL.map((j) => ({ ...j, at: -j.at })), out);
    else chainWeight(x, BONE.root, SPINE_JOINTS_FRONT, out);
    // Flank skin over the limbs moves a little with them (the limbs' own skin starts at weight 0.35).
    if (!head && p.y < 4.9) {
      const rh = segDist(p, HIND[0], HIND[1]);
      const rf = segDist(p, FORE[0], FORE[1]);
      const hindNear = rh < rf;
      const w = 0.35 * smoothstep(1.5, 0.72, hindNear ? rh : rf);
      if (w > 0.01) {
        out.bone = hindNear ? (side > 0 ? BONE.legHR : BONE.legHL) : side > 0 ? BONE.legFR : BONE.legFL;
        out.w = w;
        out.limb = 0;
      }
    }
    if (tag === T.eye) {
      const fwd = smoothstep(0.55, 0.9, Math.abs(n.z));
      out.color = clampAlbedo(mixRGB(IRIS, EYE, fwd));
      out.skin = 0;
      return;
    }
    let c = bodyC();
    out.skin = bodySkin(x, n);
    if (!head && B.t < 1) {
      // Low on the flank beside a limb, the limb's skin.
      const path = B.hind ? hindPath : forePath;
      c = mixRGB(limbColour(p, n, limbCoord(path, p), path.length, side), c, B.t);
      out.skin = LIMB_SKIN + (out.skin - LIMB_SKIN) * B.t;
    }
    if (tag === T.scute) c = mixRGB(c, scaleRGB(SCUTE, 0.8 + 0.4 * mottle(p, 0.05, 19)), 0.55);
    if (head) {
      // Head: the lip line darker, the nasal arch rough and dark, the chin paler.
      const hx = clampX(p.x, HEAD_X0, HEAD_X1);
      const lip = HEAD.at(hx, 2);
      const mouth = p.x > 12.78 ? Math.exp(-(((p.y - lip + 0.01) / 0.035) ** 2)) : 0;
      c = mixRGB(c, LIP, 0.75 * mouth);
      if (tag === T.jaw && p.y < lip - 0.06) c = mixRGB(c, BELLY, 0.25 * smoothstep(0, -0.7, n.y));
      const arch = smoothstep(9.84, 9.93, p.y) * smoothstep(12.68, 12.8, p.x) * smoothstep(13.1, 12.95, p.x);
      c = mixRGB(c, scaleRGB(BACK, 0.75 + 0.5 * mottle(p, 0.03, 23)), 0.5 * arch);
      out.skin *= 1 - 0.3 * mouth;
    }
    out.color = clampAlbedo(c);
  };
  mesh.addMesh(body.positions, body.normals, body.index, attr, body.tags);
  for (const prims of claws) {
    let lo: [number, number, number] = [Infinity, Infinity, Infinity];
    let hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const p of prims) {
      lo = [Math.min(lo[0], p.lo[0]), Math.min(lo[1], p.lo[1]), Math.min(lo[2], p.lo[2])];
      hi = [Math.max(hi[0], p.hi[0]), Math.max(hi[1], p.hi[1]), Math.max(hi[2], p.hi[2])];
    }
    const h = 0.014 * k;
    const c = meshSculpt(new Sculpt(prims), [lo[0] - 2 * h, Math.max(-0.02, lo[1] - 2 * h), lo[2] - 2 * h], [hi[0] + 2 * h, hi[1] + 2 * h, hi[2] + 2 * h], h);
    samples += c.samples;
    mesh.addMesh(c.positions, c.normals, c.index, attr, c.tags);
  }
  return { geometry: mesh.build(), triangles: mesh.triangles, samples };
}
