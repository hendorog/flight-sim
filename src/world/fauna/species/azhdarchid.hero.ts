// The azhdarchid-rig pterosaurs (Quetzalcoatlus, the small azhdarchid and, through its Look, the Pteranodon), close-up
// tier ("hero"): sculpted skins (sculpt.ts) for the nearest animal or two, so a pilot who lands beside one sees an
// animal rather than lofted tubes: the long toothless beak with its gape and the skin-covered nasoantorbital opening,
// the eye under a brow, the crest blade (the Look's), the furred (pycnofibre) torso and stiff neck, the hind legs with
// knees and plantigrade feet of four clawed toes, the wing bones with their elbow, wrist and knuckle, the three small
// clawed fingers at the knuckle that the animal walks on, and a closed membrane with a rounded trailing edge that
// meets the flank (no gap between body and wing in flight).
//
// It is the same animal as the lofted tiers (azhdarchid.ts): the same paths, sections, joints and pivots, and its
// vertices carry the same rig attributes by the same rules (torso chain by arc length, the head rigid, the legs'
// limb coordinate along the hind path, the wings' rest span |z| and the membrane's chord behind the leading edge), so
// the walk, the launch, the flap and the glide animate it unchanged and the switch to LOD0 does not move the outline.
//
// The parts are separate closed surfaces where one grid cannot hold both a long animal and its small details (the
// rectilinear grid's cell is set per axis): the body (torso, neck, legs), the head (with the crest), each wing's bones,
// each hand and each foot are meshed in their own boxes; where one part enters another (the neck into the skull, the
// humerus into the shoulder, the shin into the ankle, the fingers into the knuckle) the joint reads as the crease it
// is. The membrane is a thin closed sheet built directly (a surface net cannot resolve 8 mm over a 10 m span).

import * as THREE from 'three';
import type { GridSpec } from '../../../render/aircraft/geometry';
import { capSweep, chainWeight, clampAlbedo, mixRGB, mottle, Profile, RigMesh, RigPath, scaleRGB, smoothstep, valueNoise, type BuiltLod, type Joint, type RGB, type RigVertex, type Vec3 } from '../rig';
import { chain, ellipsoid, meshSculpt, roundCone, Sculpt, smax, smin, type GridSpacing, type SdfPrim, type V3 } from '../sculpt';
import { BONE } from '../types';
import {
  AZHDARCHID_GROUND_OFFSET_M,
  azhdarchidFold,
  CREST_DEPTH,
  ELBOW,
  HEAD,
  HEAD_SECTION,
  HIND,
  HIND_ANKLE,
  HIND_KNEE,
  KNUCKLE,
  PIVOT,
  QUETZALCOATLUS_LOOK,
  SHOULDER,
  SMALL_AZHDARCHID_LOOK,
  TORSO,
  TORSO_SECTION,
  TRAIL,
  WING,
  WRIST,
  type AzhdarchidLook,
} from './azhdarchid';

const G = AZHDARCHID_GROUND_OFFSET_M;
/** Authoring is in ground coordinates (y = 0 on the ground); geometry is at the centre of mass, as the lofted tiers. */
const g = (p: Vec3): V3 => [p[0], p[1] - G, p[2]];
const mz = (p: V3, s: number): V3 => [p[0], p[1], p[2] * s];

const T = { body: 1, head: 2, eye: 3, crest: 4, leg: 5, toe: 6, claw: 7, wing: 8, finger: 9, fingerClaw: 10 } as const;

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------------------------------------------- primitives

/** Distance from a point to an axis-aligned box (0 inside). */
function boxDist(x: number, y: number, z: number, lo: V3, hi: V3): number {
  const dx = Math.max(lo[0] - x, 0, x - hi[0]);
  const dy = Math.max(lo[1] - y, 0, y - hi[1]);
  const dz = Math.max(lo[2] - z, 0, z - hi[2]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

interface Station {
  p: THREE.Vector3;
  t: THREE.Vector3;
  u: THREE.Vector3;
  s: THREE.Vector3;
  sec: readonly number[];
}

/**
 * A loft along a curved path as a distance field: superellipse sections [halfWidth, halfTop, halfBottom, exponent]
 * perpendicular to the path, the section's up the world up made perpendicular to the path (as loftSpec), closed by
 * round ends. Exact enough near the surface for the blend and the mesher (nearest station, then the segment).
 */
function pathLoft(path: RigPath, n: number, sec: (p: THREE.Vector3, t: number) => readonly number[], tag: number, k = 0): SdfPrim {
  const st: Station[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = path.at(t, new THREE.Vector3());
    path.at(Math.max(0, t - 0.5 / n), a);
    path.at(Math.min(1, t + 0.5 / n), b);
    const tan = b.clone().sub(a).normalize();
    const up = new THREE.Vector3(0, 1, 0).addScaledVector(tan, -tan.y).normalize();
    const side = new THREE.Vector3().crossVectors(tan, up);
    const s = sec(p, t);
    st.push({ p, t: tan, u: up, s: side, sec: s });
    const r = Math.max(s[0], s[1], s[2]);
    for (let c = 0; c < 3; c++) {
      lo[c] = Math.min(lo[c], p.getComponent(c) - r);
      hi[c] = Math.max(hi[c], p.getComponent(c) + r);
    }
  }
  const sc = [0, 0, 0, 2];
  return {
    d(x, y, z) {
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i <= n; i++) {
        const q = st[i].p;
        const d2 = (x - q.x) ** 2 + (y - q.y) ** 2 + (z - q.z) ** 2;
        if (d2 < bd) {
          bd = d2;
          bi = i;
        }
      }
      // The nearer of the two segments at the nearest station.
      let seg = bi;
      let f = 0;
      let best = Infinity;
      for (const i0 of [bi - 1, bi]) {
        if (i0 < 0 || i0 >= n) continue;
        const p0 = st[i0].p;
        const p1 = st[i0 + 1].p;
        const ex = p1.x - p0.x;
        const ey = p1.y - p0.y;
        const ez = p1.z - p0.z;
        const ff = clamp(((x - p0.x) * ex + (y - p0.y) * ey + (z - p0.z) * ez) / (ex * ex + ey * ey + ez * ez), 0, 1);
        const dd = (x - p0.x - ex * ff) ** 2 + (y - p0.y - ey * ff) ** 2 + (z - p0.z - ez * ff) ** 2;
        if (dd < best) {
          best = dd;
          seg = i0;
          f = ff;
        }
      }
      const A = st[seg];
      const B = st[Math.min(n, seg + 1)];
      const cx = A.p.x + (B.p.x - A.p.x) * f;
      const cy = A.p.y + (B.p.y - A.p.y) * f;
      const cz = A.p.z + (B.p.z - A.p.z) * f;
      for (let c = 0; c < 4; c++) sc[c] = A.sec[c] + (B.sec[c] - A.sec[c]) * f;
      const vx = x - cx;
      const vy = y - cy;
      const vz = z - cz;
      const ux = A.u.x + (B.u.x - A.u.x) * f;
      const uy = A.u.y + (B.u.y - A.u.y) * f;
      const uz = A.u.z + (B.u.z - A.u.z) * f;
      const sx = A.s.x + (B.s.x - A.s.x) * f;
      const sy = A.s.y + (B.s.y - A.s.y) * f;
      const sz = A.s.z + (B.s.z - A.s.z) * f;
      const du = vx * ux + vy * uy + vz * uz;
      const ds = vx * sx + vy * sy + vz * sz;
      // Beyond the ends: the distance along the end tangent.
      let ax = 0;
      if (seg === 0 && f === 0) ax = Math.max(0, -(vx * st[0].t.x + vy * st[0].t.y + vz * st[0].t.z));
      else if (seg === n - 1 && f === 1) ax = Math.max(0, vx * st[n].t.x + vy * st[n].t.y + vz * st[n].t.z);
      const w = sc[0];
      // The upper and lower half-heights blend across the side (a hard switch at du = 0 leaves a kink the mesher
      // turns into a zigzag along the flank).
      const ry = sc[2] + (sc[1] - sc[2]) * smoothstep(-0.3, 0.3, du / Math.max(sc[1], sc[2]));
      const e = sc[3];
      const px = ds / w;
      const py = du / ry;
      const fN = (Math.abs(px) ** e + Math.abs(py) ** e) ** (1 / e);
      const L = Math.sqrt(ds * ds + du * du);
      const d2 = fN < 1e-9 ? -Math.min(w, ry) : ((fN - 1) * L) / fN;
      if (ax <= 0) return d2;
      return d2 > 0 ? Math.hypot(d2, ax) : Math.max(d2, ax);
    },
    lo: lo as unknown as V3,
    hi: hi as unknown as V3,
    k,
    op: 'add',
    tag,
  };
}

/** Points along a path between two parameters (a chain's joints). */
function pathPoints(path: RigPath, t0: number, t1: number, n: number): V3[] {
  const q = new THREE.Vector3();
  const out: V3[] = [];
  for (let i = 0; i <= n; i++) {
    path.at(t0 + ((t1 - t0) * i) / n, q);
    out.push([q.x, q.y, q.z]);
  }
  return out;
}

/** A path through `n + 1` points of another between two parameters (a part of it, for a part of the sculpt). */
function subPath(path: RigPath, t0: number, t1: number, n: number): RigPath {
  return new RigPath(pathPoints(path, t0, t1, n));
}

/** The parameter of a path where its x first reaches `x`. */
function tAtX(path: RigPath, x: number): number {
  const q = new THREE.Vector3();
  let t = 0;
  for (; t < 1; t += 0.001) if (path.at(t, q).x >= x) break;
  return t;
}

/** The parameter of a path where its |z| first reaches `z` (the wing's span coordinate), by bisection. */
function tAtZ(path: RigPath, z: number): number {
  const q = new THREE.Vector3();
  let a = 0;
  let b = 1;
  for (let i = 0; i < 40; i++) {
    const m = (a + b) / 2;
    if (Math.abs(path.at(m, q).z) < z) a = m;
    else b = m;
  }
  return (a + b) / 2;
}

/** Nearest sample of a path to p: its arc length and parameter (sideView: compare |z|, for either side's limb). */
function sampler(path: RigPath, n = 400, sideView = false): (p: THREE.Vector3) => { s: number; t: number } {
  const pts: number[] = [];
  const q = new THREE.Vector3();
  for (let i = 0; i <= n; i++) {
    path.at(i / n, q);
    pts.push(q.x, q.y, q.z);
  }
  return (p) => {
    let best = Infinity;
    let bi = 0;
    const pz = sideView ? Math.abs(p.z) : p.z;
    for (let i = 0; i <= n; i++) {
      const d = (p.x - pts[i * 3]) ** 2 + (p.y - pts[i * 3 + 1]) ** 2 + (pz - pts[i * 3 + 2]) ** 2;
      if (d < best) {
        best = d;
        bi = i;
      }
    }
    return { s: (bi / n) * path.length, t: bi / n };
  };
}

// ----------------------------------------------------------------------------------------------------- the plan

const torsoPath = new RigPath(TORSO.map(g));
const headPath = new RigPath(HEAD.map(g));
const wingPath = new RigPath(WING.map(g));
const hindPath = new RigPath(HIND.map(g));
const torsoAt = (p: Vec3): number => torsoPath.distanceTo(g(p));
const TORSO_JOINTS: Joint[] = [
  { at: torsoAt(PIVOT.spine1), bone: BONE.spine1, blend: 0.15 },
  { at: torsoAt(PIVOT.spine2), bone: BONE.spine2, blend: 0.15 },
  { at: torsoAt(PIVOT.neck1), bone: BONE.neck1, blend: 0.15 },
  { at: torsoAt(PIVOT.neck2), bone: BONE.neck2, blend: 0.3 },
  { at: torsoAt(PIVOT.head), bone: BONE.head, blend: 0.08 },
];
const NECK_START = torsoAt(PIVOT.neck1);
const torsoSec = (p: THREE.Vector3, grow = 0): number[] => [TORSO_SECTION.at(p.x, 1) + grow, TORSO_SECTION.at(p.x, 2) + grow, TORSO_SECTION.at(p.x, 3) + grow, TORSO_SECTION.at(p.x, 4)];
// The neck's last part belongs to the head's field, so it blends into the skull; the body's neck ends inside it. The
// head's part starts 3 mm inside the body's neck and swells to 1.5 mm proud over 10 cm, so the two surfaces cross at
// a grazing angle (no ledge) and never coincide.
const NECK_HEAD_X = 1.33;
const T_NECK_BODY_END = tAtX(torsoPath, 1.47);
const T_NECK_HEAD_START = tAtX(torsoPath, NECK_HEAD_X);

/** Wing bone radius by span |z| (azhdarchid.ts wr; side, fore-aft), the hero's tip kept meshable. */
const WR = new Profile([
  [0.18, 0.085, 0.09],
  [0.8, 0.07, 0.075],
  [2.18, 0.05, 0.055],
  [3.58, 0.04, 0.045],
  [4.6, 0.024, 0.026],
  [5.25, 0.008, 0.008],
]);
const wingR = (z: number): number => Math.max(0.011, 0.5 * (WR.at(z, 1) + WR.at(z, 2)));
/** Hind leg radius along the path (azhdarchid.ts r; side, fore-aft). */
const LR = new Profile([
  [0, 0.12, 0.13],
  [0.3, 0.07, 0.08],
  [0.5, 0.045, 0.05],
  [0.85, 0.032, 0.035],
  [0.93, 0.05, 0.03],
  [1, 0.045, 0.02],
]);
const legR = (t: number): number => 0.5 * (LR.at(t, 1) + LR.at(t, 2));

// The folded wing (azhdarchidFold): the global rotation of the metacarpal and where the hand (the knuckle) lands, so
// the fingers can be authored lying on the ground as the animal walks and carried back to the spread rest pose.
const FOLD = (() => {
  const { quats, hand } = azhdarchidFold();
  let q = new THREE.Quaternion();
  for (let k = 0; k < 3; k++) q = q.clone().multiply(new THREE.Quaternion(quats[k * 4], quats[k * 4 + 1], quats[k * 4 + 2], quats[k * 4 + 3]));
  return { q2inv: q.clone().invert(), hand };
})();
const KNUCKLE_B = new THREE.Vector3(...g(KNUCKLE));
/** A point given in the folded (walking) pose's body frame, right side, as rest geometry riding the metacarpal. */
function fromFold(p: V3): V3 {
  const v = new THREE.Vector3(p[0], p[1], p[2]).sub(FOLD.hand).applyQuaternion(FOLD.q2inv).add(KNUCKLE_B);
  return [v.x, v.y, v.z];
}
/** The fingers' limb coordinate: on the metacarpal, short of the knuckle's sub-joint (they ride the hand). */
const FINGER_LIMB = KNUCKLE[2] - 0.16;

// ------------------------------------------------------------------------------------------------------ fields

/** The leg path's parameter where it first comes down to height y above the ground. */
function tAtHeight(y: number): number {
  const q = new THREE.Vector3();
  let t = 0.3;
  for (; t < 1; t += 0.001) if (hindPath.at(t, q).y + G < y) break;
  return t;
}
/** The body's legs end here, inside the foot part's lower shin, which starts higher (FOOT_SHIN_TOP) and is 2 mm thicker. */
const T_BODY_LEG_END = tAtHeight(0.355);
const T_FOOT_SHIN_TOP = tAtHeight(0.41);
const T_ANKLE = tAtHeight(HIND_ANKLE[1] + 0.005);

/** Torso, neck and the legs down to the ankle. */
function bodyField(): Sculpt {
  const prims: SdfPrim[] = [pathLoft(subPath(torsoPath, 0, T_NECK_BODY_END, 24), 44, (p) => torsoSec(p), T.body)];
  // The keeled breast under the shoulders (the flight muscles on the sternum), subtle.
  prims.push(ellipsoid(g([0.22, 2.4, 0]), [0.28, 0.16, 0.2], T.body, 0.14));
  for (const s of [1, -1]) {
    const pts = pathPoints(hindPath, 0, T_BODY_LEG_END, 14).map((p) => mz(p, s));
    const radii = pts.map((_, i) => legR((i / 14) * T_BODY_LEG_END));
    // (Hard joins between the sampled cones: a smooth one swells every joint into a ring.)
    prims.push(...chain(pts, radii, T.leg, 0.1, 0));
    // Thigh muscle and the knee.
    prims.push(ellipsoid(mz(g([-0.37, 1.86, 0.235]), s), [0.12, 0.26, 0.095], T.leg, 0.08));
    prims.push(ellipsoid(mz(g(HIND_KNEE), s), [0.05, 0.055, 0.048], T.leg, 0.04));
  }
  return new Sculpt(prims, (x, y, z, tag) => {
    if (tag !== T.body) return 0;
    // Pycnofibre tufts: a faint lumpy coat (the material's fine relief is the fur's texture).
    return -0.004 * (valueNoise(x * 18, y * 18, z * 18, 3) - 0.5);
  });
}

/** The crest blade's path (the Look's; azhdarchid.ts) and its sections. */
function crestPrim(look: AzhdarchidLook): SdfPrim {
  const p0 = headPath.at(look.crestFrom, new THREE.Vector3());
  const p1 = headPath.at(look.crestTo, new THREE.Vector3());
  const top0 = HEAD_SECTION.at(look.crestFrom, 2) * 0.8;
  const top1 = HEAD_SECTION.at(look.crestTo, 2) * 0.8;
  const crest = new RigPath([
    [p1.x, p1.y + top1, 0],
    [0.5 * (p0.x + p1.x), 0.5 * (p0.y + p1.y) + 0.5 * (top0 + top1) + look.crestHeight * 0.45, 0],
    [p0.x - look.crestBack * 0.6, p0.y + top0 + look.crestHeight * 0.95, 0],
    [p0.x - look.crestBack, p0.y + top0 + look.crestHeight * 0.75, 0],
  ]);
  return pathLoft(crest, 40, (_p, t) => [Math.max(0.0105, 0.016 * (1 - 0.6 * t)), 0.02 + 0.03 * Math.sin(Math.PI * t), 0.07 + look.crestHeight * CREST_DEPTH.eval(t), 2.5], T.crest, 0.035);
}

/** The head path's parameter and height at station x (the path runs forward and down, monotone in x). */
const headLine = (() => {
  const q = new THREE.Vector3();
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= 200; i++) {
    headPath.at(i / 200, q);
    xs.push(q.x);
    ys.push(q.y);
  }
  return (x: number): [number, number] => {
    if (x <= xs[0]) return [0, ys[0]];
    for (let i = 1; i <= 200; i++)
      if (xs[i] >= x) {
        const f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
        return [(i - 1 + f) / 200, ys[i - 1] + (ys[i] - ys[i - 1]) * f];
      }
    return [1, ys[200]];
  };
})();

/** Skull, beak, eyes and crest. */
function headField(look: AzhdarchidLook): Sculpt {
  const prims: SdfPrim[] = [pathLoft(subPath(torsoPath, T_NECK_HEAD_START, 1, 8), 16, (p) => torsoSec(p, -0.003 + 0.0045 * smoothstep(NECK_HEAD_X, NECK_HEAD_X + 0.1, p.x)), T.body)];
  prims.push(pathLoft(headPath, 64, (_p, t) => [Math.max(0.007, HEAD_SECTION.at(t, 1)), Math.max(0.008, HEAD_SECTION.at(t, 2)), Math.max(0.008, HEAD_SECTION.at(t, 3)), HEAD_SECTION.at(t, 4)], T.head, 0.06));
  prims.push(crestPrim(look));
  const at = (t: number): THREE.Vector3 => headPath.at(t, new THREE.Vector3());
  // The back of the skull: the occiput over the neck's joint.
  const occ = at(0.03);
  prims.push(ellipsoid([occ.x - 0.02, occ.y - 0.03, 0], [0.09, 0.1, 0.085], T.head, 0.05));
  for (const s of [1, -1]) {
    const ep = at(0.1);
    // Eye in its socket under a brow; the orbit sits high in the skull, behind the opening.
    prims.push(ellipsoid([ep.x + 0.01, ep.y + 0.09, 0.075 * s], [0.07, 0.022, 0.035], T.head, 0.03));
    prims.push(ellipsoid([ep.x, ep.y + 0.04, 0.112 * s], [0.052, 0.044, 0.04], T.head, 0.02, 'sub'));
    prims.push(ellipsoid([ep.x, ep.y + 0.04, 0.066 * s], [0.034, 0.033, 0.034], T.eye, 0));
    // The nasoantorbital opening: a long, shallow skin-covered hollow along the side of the beak's root.
    for (const t of [0.2, 0.26, 0.32, 0.38]) {
      const c = at(t);
      const w = HEAD_SECTION.at(t, 1);
      const hgt = 0.5 * (HEAD_SECTION.at(t, 2) + HEAD_SECTION.at(t, 3));
      prims.push(ellipsoid([c.x, c.y + 0.012, (w + 0.016) * s], [0.11, hgt * 0.5, 0.03], T.head, 0.025, 'sub'));
    }
  }
  return new Sculpt(prims, (x, y, z, tag) => {
    // Fine keratin striations along the crest (the material adds the rest).
    if (tag === T.crest) return -0.0015 * Math.sin(x * 70 + 4 * valueNoise(x * 3, y * 3, z, 9));
    // The gape: a soft groove along the side where the beaks meet (a smooth profile wider than the grid cell, so
    // the mesher keeps it straight), fading out toward the tip.
    if (tag === T.head) {
      const [t, yl] = headLine(x);
      if (t < 0.13 || t > 0.9) return 0;
      const dy = (y - (yl - 0.008)) / 0.024;
      return 0.003 * Math.exp(-dy * dy) * smoothstep(0.13, 0.2, t) * smoothstep(0.9, 0.6, t);
    }
    return 0;
  });
}

/** One wing's bones from the shoulder out (s = 1 right, -1 left), with its joints. */
function armField(s: number): Sculpt {
  const t0 = tAtZ(wingPath, SHOULDER[2] + 0.005);
  const pts = pathPoints(wingPath, t0, 1, 60).map((p) => mz(p, s));
  const radii = pts.map((p) => wingR(Math.abs(p[2])));
  const prims: SdfPrim[] = [...chain(pts, radii, T.wing, 0, 0)];
  const m = (p: Vec3): V3 => mz(g(p), s);
  // The shoulder: the flight muscles' insertion swelling the humerus's root where it leaves the body.
  prims.push(ellipsoid(m([0.36, 2.74, 0.3]), [0.13, 0.11, 0.13], T.wing, 0.07));
  // The humerus's deltopectoral crest (a flange below and ahead of the shaft near the shoulder).
  prims.push(ellipsoid(m([0.43, 2.71, 0.38]), [0.05, 0.075, 0.11], T.wing, 0.05));
  // Elbow, wrist (the carpus, with the pteroid's base forward) and the knuckle (the wing finger's joint).
  prims.push(ellipsoid(m(ELBOW), [0.085, 0.08, 0.08], T.wing, 0.04));
  prims.push(ellipsoid(m(WRIST), [0.075, 0.062, 0.07], T.wing, 0.035));
  prims.push(ellipsoid(m([WRIST[0] + 0.07, WRIST[1], WRIST[2] - 0.05]), [0.05, 0.03, 0.035], T.wing, 0.03));
  prims.push(ellipsoid(m(KNUCKLE), [0.058, 0.052, 0.06], T.wing, 0.03));
  // The wing finger's phalanx joints: slight swellings.
  for (const z of [4.25, 4.78, 5.08]) {
    const p = wingPath.at(tAtZ(wingPath, z), new THREE.Vector3());
    const r = wingR(z) * 1.25;
    prims.push(ellipsoid([p.x, p.y, p.z * s], [r * 1.3, r, r], T.wing, 0.012));
  }
  return new Sculpt(prims);
}

/** The three small fingers at the knuckle (s = 1 right), authored as they lie on the ground in the walking fold. */
function fingerPrims(s: number): SdfPrim[] {
  const out: SdfPrim[] = [];
  const h = FOLD.hand;
  // Digits I-III fan outward and back from the hand (pterosaur manus prints point laterally to posterolaterally).
  const digits = [
    { ang: 0.35, len: 0.085, r: 0.014 },
    { ang: 0.8, len: 0.1, r: 0.015 },
    { ang: 1.25, len: 0.11, r: 0.0145 },
  ];
  const y0 = h.y + 0.005;
  for (const d of digits) {
    const dir = (f: number, drop: number): V3 => [h.x - Math.sin(d.ang) * d.len * f, y0 - drop, h.z + Math.cos(d.ang) * d.len * f];
    const pts = [dir(0, 0), dir(0.45, 0.012), dir(0.8, 0.022), dir(1, 0.026)].map(fromFold).map((p) => mz(p, s));
    out.push(...chain(pts, [d.r * 1.2, d.r, d.r * 0.85, d.r * 0.75], T.finger, 0, 0.008));
    // The claw: a curved keratin hook past the last joint, down to the ground.
    const c = [dir(1, 0.026), dir(1.22, 0.034), dir(1.36, 0.052)].map(fromFold).map((p) => mz(p, s));
    out.push(...chain(c, [d.r * 0.7, d.r * 0.42, 0.0025], T.fingerClaw, 0.006, 0.004));
  }
  return out;
}

/** One foot from the ankle down (s = 1 right): ankle, metatarsus, the sole pad, four clawed toes. */
function footPrims(s: number): SdfPrim[] {
  const m = (p: Vec3): V3 => mz(g(p), s);
  const out: SdfPrim[] = [];
  // The lower shin (over the end of the body's leg, 2 mm proud), the ankle and the metatarsus.
  const shin = pathPoints(hindPath, T_FOOT_SHIN_TOP, T_ANKLE, 4).map((p) => mz(p, s));
  out.push(...chain(shin, shin.map((_, i) => legR(T_FOOT_SHIN_TOP + ((T_ANKLE - T_FOOT_SHIN_TOP) * i) / 4) + 0.002), T.leg, 0, 0));
  out.push(ellipsoid(m(HIND_ANKLE), [0.042, 0.04, 0.04], T.leg, 0.025));
  out.push(roundCone(m(HIND_ANKLE), m([-0.39, 0.06, 0.232]), 0.036, 0.03, T.leg, 0.02));
  // The sole: plantigrade, a long pad under the metatarsus and the toes' bases.
  out.push(ellipsoid(m([-0.4, 0.035, 0.232]), [0.11, 0.03, 0.045], T.toe, 0.03));
  const toes = [
    { dz: -0.03, ang: -0.22, len: 0.14 },
    { dz: -0.01, ang: -0.07, len: 0.165 },
    { dz: 0.012, ang: 0.08, len: 0.16 },
    { dz: 0.032, ang: 0.24, len: 0.13 },
  ];
  for (const t of toes) {
    const base: Vec3 = [-0.33, 0.035, 0.232 + t.dz];
    const at = (f: number, y: number): Vec3 => [base[0] + Math.cos(t.ang) * t.len * f, y, base[2] + Math.sin(t.ang) * t.len * f];
    out.push(...chain([m(at(0, 0.034)), m(at(0.5, 0.026)), m(at(0.85, 0.022))], [0.019, 0.0145, 0.012], T.toe, 0.015, 0.008));
    out.push(...chain([m(at(0.85, 0.024)), m(at(1.0, 0.018)), m(at(1.1, 0.006))], [0.009, 0.0055, 0.0018], T.claw, 0.005, 0.003));
  }
  return out;
}

// --------------------------------------------------------------------------------------------------- membrane

/**
 * One wing's membrane (s = 1 right, -1 left) as a closed thin sheet: rows outward along the span, each row a loop
 * from the leading edge (inside the wing bones) back over the top to the rounded trailing edge and forward under the
 * bottom, over the lofted membrane's span (the same edges, so the outline and the fold match LOD0). Capped at both
 * ends (capSweep). (A root run on to the flank was tried: whatever its weights, it either hung below the chest with
 * the wing folded or rose off the back on the upstroke.)
 */
function membraneSpec(s: number, rows: number, half: number): { spec: GridSpec; leAt: (u: number, out: THREE.Vector3) => void } {
  const leAt = (u: number, out: THREE.Vector3): void => {
    wingPath.at(0.03 + 0.97 * u, out);
    out.z = Math.abs(out.z) * s;
  };
  const le = new THREE.Vector3();
  const teAt = (u: number, out: THREE.Vector3): void => {
    leAt(u, le);
    const z = Math.abs(le.z);
    out.set(TRAIL.at(z, 1), TRAIL.at(z, 2) - G, le.z);
  };
  const M = 12;
  const te = new THREE.Vector3();
  const spec: GridSpec = {
    rows,
    cols: 2 * M + 1,
    wrap: true,
    flip: s > 0,
    position(i, j, out) {
      const u = i / (rows - 1);
      leAt(u, le);
      teAt(u, te);
      const jj = j % (2 * M);
      const top = jj <= M;
      const c = top ? jj / M : (2 * M - jj) / M;
      const chord = Math.hypot(te.x - le.x, te.y - le.y);
      // Thickness: flat, rounded at the trailing edge, thinning out to the tip; a light camber (higher mid-chord).
      const th = half * Math.sqrt(Math.max(0, 1 - (2 * c - 1) ** 8)) * (1 - 0.6 * smoothstep(0.85, 1, u));
      const camber = 0.035 * chord * Math.sin(Math.PI * c) * smoothstep(0, 0.15, u);
      out.lerpVectors(le, te, c);
      out.y += camber + (top ? th : -th);
    },
  };
  return { spec, leAt };
}

// ---------------------------------------------------------------------------------------------------- spacing

/** Grid cell sizes, m (`k` scales them: tests use a coarse build). */
const SPACING = {
  // Fine across the thin parts (shins, neck, wing bones), coarser along them.
  body: (k: number): GridSpacing => ({ x: (v) => k * (v > -0.64 && v < -0.06 ? 0.02 : v > 0.55 ? 0.02 : 0.029), y: (v) => k * (v < -0.55 ? 0.034 : v > 0.55 ? 0.021 : 0.028), z: (v) => k * (Math.abs(v) > 0.14 ? 0.019 : 0.022) }),
  // (The crest blade, thin in z and above y 2.7 or behind x 1.45, keeps its grid whatever the species' scale.)
  head: (k: number, big = 1): GridSpacing => ({ x: (v) => k * (v < 1.25 ? 0.03 : v < 1.45 ? 0.02 : big * (v < 2.1 ? 0.0145 : 0.019)), y: (v) => k * (v > 2.7 ? 0.026 : big * (v > 2.25 ? 0.0135 : 0.017)), z: (v) => k * (Math.abs(v) < 0.018 ? 0.006 : big * 0.0145) }),
  // Wing bones: fine where the slim wing finger sweeps back (x < 0.15) and toward the tip.
  arm: (k: number): GridSpacing => ({ x: (v) => k * (v < 0.15 ? 0.014 : 0.023), y: k * 0.0155, z: (v) => k * (Math.abs(v) > 4.4 ? 0.013 : Math.abs(v) > 3.3 ? 0.02 : 0.03) }),
  hand: (k: number): number => k * 0.007,
  foot: (k: number): number => k * 0.0105,
};

function boundsOf(prims: readonly SdfPrim[], pad: number): { lo: V3; hi: V3 } {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of prims) {
    if (p.op !== 'add') continue;
    for (let c = 0; c < 3; c++) {
      lo[c] = Math.min(lo[c], p.lo[c] - pad);
      hi[c] = Math.max(hi[c], p.hi[c] + pad);
    }
  }
  return { lo: lo as unknown as V3, hi: hi as unknown as V3 };
}

// ----------------------------------------------------------------------------------------------------- build

const EYE: RGB = [0.022, 0.017, 0.012];
const CLAW: RGB = [0.04, 0.034, 0.028];
const PAD: RGB = [0.055, 0.048, 0.04];

const headT = sampler(headPath, 240);
const torsoS = sampler(torsoPath, 400);
const hindS = sampler(hindPath, 240, true);

/** Distance from p to the segment a-b (3D). */
function segDist(p: THREE.Vector3, a: V3, b: V3): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const t = clamp(((p.x - a[0]) * abx + (p.y - a[1]) * aby + (p.z - a[2]) * abz) / (abx * abx + aby * aby + abz * abz), 0, 1);
  return Math.hypot(p.x - a[0] - abx * t, p.y - a[1] - aby * t, p.z - a[2] - abz * t);
}

/**
 * Build the close-up tier of an azhdarchid-rig Look. `k` scales the grid (tests: coarse); `big` scales only the large
 * parts' grids (body, head, wing bones), for the species drawn smaller than the Quetzalcoatlus (fewer triangles for
 * the same detail on screen; the hands and feet keep theirs, which their toes and claws need to hold together).
 */
export function buildAzhdarchidHero(look: AzhdarchidLook, k = 1, big = 1): BuiltLod & { samples: number } {
  const mesh = new RigMesh();
  let samples = 0;

  const wingAttr = (p: THREE.Vector3, out: { bone: number; w: number; limb: number }): void => {
    const span = Math.abs(p.z);
    out.bone = p.z >= 0 ? BONE.wingR : BONE.wingL;
    out.w = smoothstep(0.12, 0.42, span);
    out.limb = span;
  };
  const legAttr = (p: THREE.Vector3, out: { bone: number; w: number; limb: number }): number => {
    const { s, t } = hindS(p);
    out.bone = p.z >= 0 ? BONE.legHR : BONE.legHL;
    out.w = 0.4 + 0.6 * smoothstep(0, 0.35, s);
    out.limb = s;
    return t;
  };

  /** Legs and feet (the body's legs and the foot parts share it, so the ankle shows no seam of colour). */
  const legLook = (info: { p: THREE.Vector3; n: THREE.Vector3; u: number }, out: RigVertex): void => {
    const p = info.p;
    const t = legAttr(p, out);
    let c = mixRGB(look.body, look.beak, smoothstep(0.5, 0.9, t));
    c = scaleRGB(c, 1 - 0.3 * smoothstep(0.4, 0, out.limb));
    const under = info.u === T.toe ? smoothstep(-0.15, -0.6, info.n.y) : 0;
    if (info.u === T.toe) c = mixRGB(scaleRGB(c, 0.88), PAD, under);
    if (info.u === T.claw) c = CLAW;
    out.color = clampAlbedo(scaleRGB(c, 0.9 + 0.2 * mottle(p, 0.05, 23)));
    // Furred thigh; fine scales down the shin, small scutes over the toes, smooth pads and claws.
    out.skin = info.u === T.claw ? 0.0015 : info.u === T.toe ? 0.0045 - 0.0015 * under : 0.0021 + 0.0029 * smoothstep(0.7, 1.2, out.limb);
  };

  const hipR: V3 = g(HIND[0]);
  const hipK: V3 = g([-0.25, 1.4, 0.25]);
  /** Torso and neck (the body's and the neck's last part in the head's field): the spine chain, fur colours. */
  const torsoLook = (info: { p: THREE.Vector3; n: THREE.Vector3 }, out: RigVertex): void => {
    const p = info.p;
    const { s } = torsoS(p);
    chainWeight(s, BONE.root, TORSO_JOINTS, out);
    // Flank skin over the thigh moves a little with the leg (the thigh's own skin starts at weight 0.4).
    const side = p.z >= 0 ? 1 : -1;
    const r = segDist(p, mz(hipR, side), mz(hipK, side));
    const wl = 0.4 * smoothstep(0.3, 0.13, r);
    if (wl > 0.01 && s < NECK_START) {
      out.bone = side > 0 ? BONE.legHR : BONE.legHL;
      out.w = wl;
      out.limb = 0;
    }
    const neck = smoothstep(NECK_START - 0.2, NECK_START + 0.4, s);
    let c = mixRGB(look.back, look.body, smoothstep(0.5, -0.4, info.n.y));
    c = mixRGB(c, look.neck, neck);
    c = scaleRGB(c, 0.9 + 0.2 * mottle(p, 0.12, 21));
    c = scaleRGB(c, 1 - 0.25 * smoothstep(0, -0.8, info.n.y) * (1 - neck));
    out.color = clampAlbedo(c);
    // Pycnofibres: a fine, soft coat (the detail material's relief at a small size reads as fur, not scales).
    out.skin = 0.0021;
  };

  // The body: torso and neck on the spine chain, the legs on theirs.
  const body = bodyField();
  const bodyMesh = meshSculpt(body, [-1.06, 0.15 - G, -0.43], [2.06, 4.9 - G, 0.43], SPACING.body(k * big));
  samples += bodyMesh.samples;
  mesh.addMesh(
    bodyMesh.positions,
    bodyMesh.normals,
    bodyMesh.index,
    (info, out) => {
      const p = info.p;
      if (info.u === T.leg) {
        legLook(info, out);
        return;
      }
      torsoLook(info, out);
    },
    bodyMesh.tags,
  );

  // The head: rigid on the head bone.
  const head = headField(look);
  const hb = boundsOf(head.prims, 0.03);
  const headMesh = meshSculpt(head, hb.lo, hb.hi, SPACING.head(k, big));
  samples += headMesh.samples;
  const ep = headPath.at(0.1, new THREE.Vector3());
  mesh.addMesh(
    headMesh.positions,
    headMesh.normals,
    headMesh.index,
    (info, out) => {
      const p = info.p;
      if (info.u === T.body) {
        torsoLook(info, out);
        return;
      }
      out.bone = BONE.head;
      out.w = 1;
      if (info.u === T.eye) {
        const fwd = smoothstep(0.4, 0.95, Math.abs(info.n.z));
        out.color = clampAlbedo(mixRGB([0.06, 0.045, 0.02], EYE, fwd));
        out.skin = 0;
        return;
      }
      if (info.u === T.crest) {
        let c = scaleRGB(look.crest, 0.85 + 0.3 * mottle(p, 0.05, 5));
        c = scaleRGB(c, 0.9 + 0.2 * smoothstep(-0.2, 0.6, info.n.y));
        out.color = clampAlbedo(c);
        out.skin = 0.0021;
        return;
      }
      const { t } = headT(p);
      let c = mixRGB(look.neck, look.beak, smoothstep(0.12, 0.3, t));
      c = scaleRGB(c, 1 - 0.3 * smoothstep(0.8, 1, t));
      // A darker ring of skin about the eye (the gape is the field's groove).
      const eyeD = Math.hypot(p.x - ep.x, p.y - (ep.y + 0.04), Math.abs(p.z) - 0.08);
      c = scaleRGB(c, 1 - 0.35 * smoothstep(0.075, 0.045, eyeD));
      out.color = clampAlbedo(c);
      // Furred skin over the skull, smooth keratin on the beak.
      // Furred skin over the skull, the beak's keratin a little smoother and glossier.
      out.skin = 0.0021 - 0.0005 * smoothstep(0.1, 0.24, t);
    },
    headMesh.tags,
  );

  // The wings: bones, fingers, membranes; and the feet.
  for (const s of [1, -1]) {
    const arm = armField(s);
    const ab = boundsOf(arm.prims, 0.03);
    const armMesh = meshSculpt(arm, ab.lo, ab.hi, SPACING.arm(k * big));
    samples += armMesh.samples;
    mesh.addMesh(
      armMesh.positions,
      armMesh.normals,
      armMesh.index,
      (info, out) => {
        wingAttr(info.p, out);
        let c = mixRGB(look.body, look.membraneEdge, smoothstep(1.0, 3.0, out.limb) * 0.6);
        // At the shoulder the arm wears the torso's colours (back above, pale below), so it joins the body unseen.
        const torso = scaleRGB(mixRGB(look.back, look.body, smoothstep(0.5, -0.4, info.n.y)), 1 - 0.25 * smoothstep(0, -0.8, info.n.y));
        c = mixRGB(torso, c, smoothstep(0.35, 1.1, out.limb));
        c = scaleRGB(c, 0.9 + 0.2 * mottle(info.p, 0.1, 31));
        out.color = clampAlbedo(c);
        out.skin = 0.0022;
      },
      armMesh.tags,
    );

    const hand = new Sculpt(fingerPrims(s));
    const hbx = boundsOf(hand.prims, 0.012);
    const handMesh = meshSculpt(hand, hbx.lo, hbx.hi, SPACING.hand(k));
    samples += handMesh.samples;
    mesh.addMesh(
      handMesh.positions,
      handMesh.normals,
      handMesh.index,
      (info, out) => {
        wingAttr(info.p, out);
        out.limb = FINGER_LIMB;
        out.w = 1;
        const claw = info.u === T.fingerClaw;
        out.color = clampAlbedo(claw ? CLAW : scaleRGB(mixRGB(look.body, look.beak, 0.6), 0.85 + 0.2 * mottle(info.p, 0.03, 7)));
        out.skin = claw ? 0.0015 : 0.004;
      },
      handMesh.tags,
    );

    const foot = new Sculpt(footPrims(s));
    const fb = boundsOf(foot.prims, 0.012);
    const footMesh = meshSculpt(foot, fb.lo, fb.hi, SPACING.foot(k));
    samples += footMesh.samples;
    mesh.addMesh(
      footMesh.positions,
      footMesh.normals,
      footMesh.index,
      legLook,
      footMesh.tags,
    );

    const rows = Math.max(12, Math.round(60 / k));
    const { spec, leAt } = membraneSpec(s, rows, 0.004);
    const capped = capSweep(spec, { start: true, end: true }, 0.25);
    const le = new THREE.Vector3();
    mesh.add(capped, (info, out) => {
      wingAttr(info.p, out);
      const u = info.u;
      leAt(clamp(u, 0, 1), le);
      out.chord = Math.max(0, le.x - info.p.x);
      const te = TRAIL.at(Math.abs(le.z), 1);
      const tChord = clamp((le.x - info.p.x) / Math.max(0.05, le.x - te), 0, 1);
      const span = clamp(u, 0, 1);
      let c = mixRGB(look.membrane, look.membraneEdge, smoothstep(0.55, 1.0, tChord) * 0.7 + smoothstep(0.75, 1.0, span) * 0.5);
      // Actinofibrils: fine stiffening fibres running out along the distal wing, and a faint mottle.
      const fib = 0.5 + 0.5 * Math.sin(Math.abs(info.p.z) * 55 + 2.5 * valueNoise(info.p.z * 4, tChord * 5, 0, 51));
      c = scaleRGB(c, 0.95 + 0.035 * fib * smoothstep(0.3, 0.6, span) + 0.04 * Math.sin(info.p.z * 3.1 + info.p.x * 1.3) + 0.1 * mottle(info.p, 0.3, 41));
      // The bottom face a shade paler (light through the membrane, less weathering).
      if (info.n.y < 0) c = scaleRGB(c, 1.08);
      out.color = clampAlbedo(c);
      out.skin = 0.0022;
    });
  }

  return { geometry: mesh.build(), triangles: mesh.triangles, samples };
}

export function buildQuetzalcoatlusHero(k = 1): BuiltLod & { samples: number } {
  return buildAzhdarchidHero(QUETZALCOATLUS_LOOK, k);
}

/** The small azhdarchid is drawn at 0.43 of the Quetzalcoatlus: a coarser grid on its large parts. */
export function buildSmallAzhdarchidHero(k = 1): BuiltLod & { samples: number } {
  return buildAzhdarchidHero(SMALL_AZHDARCHID_LOOK, k, 1.25);
}
