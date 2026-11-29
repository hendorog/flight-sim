// Tyrannosaurus rex, close-up tier ("hero"): a sculpted skin (sculpt.ts) for the nearest animal or two, so a
// pilot who lands or hovers beside one sees an animal rather than a lofted tube: a deep skull with a wide back, the
// orbits under brow bosses, the lacrimal horn, the antorbital hollow and the nostril; lips with the tips of the upper
// teeth showing; a separate lower jaw (the roar opens it) with its tooth row, tongue and mouth lining; a muscular
// neck with skin folds; drumstick thighs, a calf, slim metatarsals, three forward toes with pads and claws and the
// dewclaw; the two-fingered arms with claws.
//
// It is the same animal as the lofted tiers (tyrannosaurus.ts): the same spine, joints and pivots, and its vertices
// carry the same rig attributes (bone, weight, limb coordinate) by the same rules, so the theropod pose animates it
// unchanged and the switch to LOD0 does not move the silhouette.
//
// Region tags (sculpt primitives) select the attribute rule and the colour.

import * as THREE from 'three';
import { capSweep, chainWeight, clampAlbedo, mixRGB, mottle, Profile, RigMesh, RigPath, scaleRGB, smoothstep, tubeSpec, valueNoise, type BuiltLod, type RGB, type Vec3 } from '../rig';
import { chain, ellipsoid, loftX, meshSculpt, roundCone, Sculpt, type GridSpacing, type SdfPrim, type V3 } from '../sculpt';
import { BONE } from '../types';
import {
  ANKLE,
  ARM,
  BACK,
  BALL,
  BELLY,
  bodyColour,
  BROW,
  CLAW,
  ELBOW,
  EYE,
  FLANK,
  HIND,
  HIP,
  JAW_PIVOT,
  KNEE,
  MOUTH,
  SECTION,
  SHOULDER,
  SPINE,
  SPINE_JOINTS_FRONT,
  SPINE_JOINTS_TAIL,
  TEETH,
  WRIST,
} from './tyrannosaurus';

const T = { body: 1, skull: 2, eye: 3, leg: 4, toe: 5, claw: 6, arm: 7, handClaw: 8, jaw: 9, tongue: 10 } as const;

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

// Skull (no lower jaw): station x, top of the skull, the lip line (lower edge of the upper jaw), half-width, and the
// section exponent (boxier at the snout, rounder over the cheeks). Sue (FMNH PR 2081) proportions: 1.4 m long, the
// back of the skull ~0.9 m wide behind the forward-facing orbits, a narrow snout.
const SKULL = new Profile([
  [3.3, 3.62, 3.06, 0.34, 2.1],
  [3.45, 3.73, 3.04, 0.41, 2.2],
  [3.62, 3.86, 3.02, 0.47, 2.4],
  [3.84, 3.89, 3.05, 0.49, 2.6],
  [4.02, 3.84, 3.08, 0.4, 2.8],
  [4.22, 3.76, 3.1, 0.3, 3.0],
  [4.46, 3.66, 3.11, 0.255, 3.0],
  [4.7, 3.56, 3.115, 0.225, 2.9],
  [4.9, 3.46, 3.125, 0.195, 2.7],
  [5.02, 3.38, 3.14, 0.16, 2.4],
]);
// Lower jaw: station x, top (inside the upper jaw when shut), bottom, half-width (inside the upper tooth row).
const JAW = new Profile([
  [3.4, 3.12, 2.9, 0.4],
  [3.6, 3.12, 2.8, 0.43],
  [3.85, 3.13, 2.8, 0.42],
  [4.1, 3.14, 2.87, 0.25],
  [4.4, 3.15, 2.93, 0.19],
  [4.7, 3.155, 2.97, 0.165],
  [4.97, 3.16, 3.02, 0.13],
]);
const JAW_X0 = 3.4;
const JAW_X1 = 4.97;

/** Skull section at x: [cy, w, top, bot, e] (the centre a little below mid-height: a rounded crown, a firm lip). */
function skullSec(x: number): number[] {
  const top = SKULL.at(x, 1);
  const lip = SKULL.at(x, 2);
  const cy = lip + 0.42 * (top - lip);
  return [cy, SKULL.at(x, 3), top - cy, cy - lip, SKULL.at(x, 4)];
}

/** Trunk, tail and neck section at x, from the lofted tiers' SECTION; the throat rises to meet the jaw. */
function trunkSec(x: number): number[] {
  const sy = spineY(x);
  let bot = SECTION.at(x, 3);
  // The gular region: forward of the neck the throat runs under the back of the jaw (the jaw is its own surface, so
  // the throat tucks in just below and inside it rather than rising into the skull).
  if (x > 2.9) {
    const yLow = sy - bot;
    const target = 2.84 + 0.12 * smoothstep(3.55, 3.75, x);
    bot = sy - (yLow + (Math.max(yLow, target) - yLow) * smoothstep(2.9, 3.55, x));
  }
  // Forward of x 3.2 the neck stays inside the back of the skull (no collar where they meet).
  let w = SECTION.at(x, 1);
  let top = SECTION.at(x, 2);
  if (x > 3.2) {
    const f = smoothstep(3.2, 3.5, x);
    const sx = Math.max(3.3, x);
    w = Math.min(w, w + (SKULL.at(sx, 3) - 0.07 - w) * f);
    top = Math.min(top, top + (SKULL.at(sx, 1) - 0.1 - sy - top) * f);
  }
  return [sy, w, top, bot, x > 2.6 ? 2.3 : 2.35];
}

const mirrorZ = (p: V3, s: number): V3 => [p[0], p[1], p[2] * s];

/** One side's leg, foot and arm primitives (s = +1 right, -1 left). */
function limbs(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  const out: SdfPrim[] = [];
  // Thigh: the femur's round cone with the drumstick muscle mass (iliotibialis, caudofemoralis behind).
  out.push(roundCone(m(HIP), m(KNEE), 0.44, 0.24, T.leg, 0.32));
  out.push(ellipsoid(m([0.12, 2.42, 0.76]), [0.6, 0.72, 0.34], T.leg, 0.22));
  out.push(ellipsoid(m([-0.28, 2.6, 0.62]), [0.5, 0.45, 0.3], T.leg, 0.25));
  // Knee and shin, with the calf (gastrocnemius) behind the upper shin.
  out.push(roundCone(m(KNEE), m(ANKLE), 0.21, 0.115, T.leg, 0.08));
  out.push(roundCone(m([0.3, 1.64, 0.71]), m([0.02, 0.98, 0.68]), 0.2, 0.1, T.leg, 0.1));
  // Ankle and the long, slim metatarsus.
  out.push(roundCone(m(ANKLE), m(BALL), 0.12, 0.1, T.leg, 0.05));
  // Toes II (inner), III (middle, longest), IV (outer): phalanges with pads, then the claw.
  const toe = (start: V3, dir: number, len: number, r0: number): void => {
    const c = Math.cos(dir);
    const sn = Math.sin(dir);
    const pt = (f: number, y: number): V3 => m([start[0] + c * len * f, y, start[2] + sn * len * f]);
    out.push(...chain([pt(0, 0.1), pt(0.38, 0.078), pt(0.7, 0.068), pt(0.86, 0.062)], [r0, r0 * 0.82, r0 * 0.72, r0 * 0.6], T.toe, 0.05, 0.03));
    // Pads under the joints.
    out.push(ellipsoid(pt(0.38, 0.045), [0.07, 0.04, r0 * 0.85], T.toe, 0.03));
    out.push(ellipsoid(pt(0.7, 0.04), [0.06, 0.035, r0 * 0.75], T.toe, 0.03));
    // The claw: a blunt, slightly hooked cone (theropod pes unguals are broad and flat beneath).
    out.push(...chain([pt(0.86, 0.064), pt(1.0, 0.045), pt(1.07, 0.02)], [r0 * 0.55, r0 * 0.32, 0.012], T.claw, 0.02, 0.01));
  };
  toe([BALL[0] + 0.05, 0, BALL[2]], 0, 0.68, 0.085);
  toe([BALL[0], 0, BALL[2] - 0.04], -0.36, 0.52, 0.075);
  toe([BALL[0], 0, BALL[2] + 0.04], 0.36, 0.55, 0.075);
  // The dewclaw (digit I) up the inside back of the metatarsus.
  out.push(...chain([m([0.02, 0.3, 0.6]), m([0.09, 0.22, 0.58]), m([0.14, 0.17, 0.575])], [0.04, 0.03, 0.01], T.claw, 0.03, 0.01));
  // Arm: upper arm into the chest, forearm, two fingers with claws.
  out.push(roundCone(m(SHOULDER), m(ELBOW), 0.12, 0.08, T.arm, 0.12));
  out.push(roundCone(m(ELBOW), m(WRIST), 0.075, 0.058, T.arm, 0.03));
  out.push(...chain([m(WRIST), m([2.67, 2.18, 0.665]), m([2.73, 2.12, 0.67])], [0.05, 0.034, 0.028], T.arm, 0.02, 0.01));
  out.push(...chain([m([2.73, 2.12, 0.67]), m([2.79, 2.06, 0.67]), m([2.8, 2.01, 0.665])], [0.026, 0.016, 0.005], T.handClaw, 0.01, 0.005));
  out.push(...chain([m([2.55, 2.25, 0.61]), m([2.7, 2.16, 0.6]), m([2.78, 2.09, 0.595])], [0.048, 0.034, 0.028], T.arm, 0.02, 0.01));
  out.push(...chain([m([2.78, 2.09, 0.595]), m([2.85, 2.02, 0.59]), m([2.86, 1.96, 0.585])], [0.026, 0.016, 0.005], T.handClaw, 0.01, 0.005));
  return out;
}

/** Head features of one side: orbit, eye, brow bosses, lacrimal horn, antorbital hollow, nostril. */
function headSide(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  return [
    // The lacrimal horn and the postorbital boss: rough bosses over and behind the eye.
    ellipsoid(m([4.04, 3.745, 0.33]), [0.16, 0.028, 0.05], T.skull, 0.07),
    ellipsoid(m([3.9, 3.74, 0.4]), [0.08, 0.035, 0.05], T.skull, 0.07),
    // The cheek (jugal) flare below and behind the orbit.
    ellipsoid(m([3.78, 3.34, 0.44]), [0.2, 0.14, 0.08], T.skull, 0.08),
    // The orbit, carved, then the eye in it (forward and outward: T. rex had binocular vision).
    ellipsoid(m([3.97, 3.665, 0.46]), [0.07, 0.055, 0.085], T.skull, 0.03, 'sub'),
    ellipsoid(m([3.975, 3.66, 0.375]), [0.044, 0.042, 0.044], T.eye, 0),
    // The antorbital and maxillary hollows (skin over the fenestrae): shallow.
    ellipsoid(m([4.3, 3.42, 0.3]), [0.17, 0.085, 0.05], T.skull, 0.05, 'sub'),
    ellipsoid(m([4.55, 3.36, 0.25]), [0.06, 0.04, 0.03], T.skull, 0.03, 'sub'),
    // The nostril near the tip of the snout.
    ellipsoid(m([4.93, 3.355, 0.13]), [0.05, 0.024, 0.03], T.skull, 0.015, 'sub'),
  ];
}

/** Skin relief at the mesh scale: neck folds, brow and snout rugosity (finer scales are the material's). */
function relief(x: number, y: number, z: number, tag: number): number {
  if (tag === T.body && x > 2.4 && x < 3.6) {
    // Transverse folds on the neck, strongest on its underside and sides.
    const side = smoothstep(spineY(x) + 0.2, spineY(x) - 0.4, y);
    return -0.007 * side * Math.sin(x * 38 + 3 * valueNoise(x * 2, y * 2, z * 2, 5)) * smoothstep(2.4, 2.7, x) * smoothstep(3.6, 3.3, x);
  }
  if (tag === T.skull) {
    // Rugose skin over the bosses and the top of the snout.
    const top = smoothstep(SKULL.at(x, 1) - 0.12, SKULL.at(x, 1), y);
    const n = valueNoise(x * 22, y * 22, z * 22, 11) - 0.5;
    return -0.012 * n * top;
  }
  return 0;
}

let bodyField: Sculpt | null = null;
let jawField: Sculpt | null = null;

/** The body field: trunk, tail and neck, the skull and its features, the limbs. */
export function tyrannosaurusHeroField(): Sculpt {
  if (bodyField) return bodyField;
  const prims: SdfPrim[] = [loftX(-7.3, 3.72, trunkSec, [-7.45, 1.8, -0.9], [3.95, 4.05, 0.9], T.body, 0)];
  // The pubic boot: the belly's keel ahead of the legs.
  prims.push(ellipsoid([0.5, 2.08, 0], [0.55, 0.22, 0.3], T.body, 0.3));
  prims.push(loftX(3.3, 5.02, skullSec, [3.0, 2.95, -0.6], [5.2, 4.0, 0.6], T.skull, 0.26));
  prims.push(...headSide(1), ...headSide(-1));
  prims.push(...limbs(1), ...limbs(-1));
  bodyField = new Sculpt(prims, relief);
  return bodyField;
}

/** The lower jaw field: the dentary and its muscles, the mouth floor and the tongue. */
export function tyrannosaurusJawField(): Sculpt {
  if (jawField) return jawField;
  const sec = (x: number): number[] => {
    const top = JAW.at(x, 1);
    const bot = JAW.at(x, 2);
    const cy = top - 0.35 * (top - bot);
    return [cy, JAW.at(x, 3), top - cy, cy - bot, 2.6];
  };
  const prims: SdfPrim[] = [loftX(JAW_X0, JAW_X1, sec, [3.25, 2.75, -0.5], [5.1, 3.2, 0.5], T.jaw, 0)];
  // The mouth floor between the tooth rows, and the tongue in it.
  prims.push(ellipsoid([4.25, 3.17, 0], [0.75, 0.05, 0.12], T.jaw, 0.04, 'sub'));
  prims.push(ellipsoid([4.05, 3.1, 0], [0.5, 0.045, 0.12], T.tongue, 0.03));
  jawField = new Sculpt(prims);
  return jawField;
}

/** The hind-limb path sampled for limb coordinates (arc length from the hip). */
const legSamples = (() => {
  const path = new RigPath(HIND);
  const p = new THREE.Vector3();
  const pts: [number, number, number][] = [];
  for (let i = 0; i <= 240; i++) {
    path.at(i / 240, p);
    pts.push([p.x, p.y, (i / 240) * path.length]);
  }
  const ball = pts.reduce((b, q) => (Math.hypot(q[0] - BALL[0], q[1] - BALL[1]) < Math.hypot(b[0] - BALL[0], b[1] - BALL[1]) ? q : b));
  return { pts, ballS: ball[2] };
})();

/** Limb coordinate of a leg or foot point (side view; the toes continue past the ball of the foot). */
function legCoord(p: THREE.Vector3, tag: number): number {
  if (tag === T.toe || (tag === T.claw && p.y < 0.2)) return legSamples.ballS + Math.hypot(p.x - BALL[0], p.y - BALL[1], Math.abs(p.z) - BALL[2]);
  let best = Infinity;
  let s = 0;
  for (const q of legSamples.pts) {
    const d = (p.x - q[0]) ** 2 + (p.y - q[1]) ** 2;
    if (d < best) {
      best = d;
      s = q[2];
    }
  }
  return s;
}

const armPath = new RigPath(ARM);
const armLen = armPath.length;
function armCoord(p: THREE.Vector3): number {
  const q = new THREE.Vector3();
  let best = Infinity;
  let s = 0;
  for (let i = 0; i <= 60; i++) {
    armPath.at(i / 60, q);
    const d = (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (Math.abs(p.z) - q.z) ** 2;
    if (d < best) {
      best = d;
      s = (i / 60) * armLen;
    }
  }
  return s;
}

const EYE_IRIS: RGB = [0.07, 0.045, 0.012];
const LIP: RGB = [0.07, 0.05, 0.035];
const PAD: RGB = [0.05, 0.042, 0.034];

/** Distance from p to the segment a-b (3D). */
function segDist(p: THREE.Vector3, a: Vec3, b: Vec3): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const t = Math.min(1, Math.max(0, ((p.x - a[0]) * abx + (p.y - a[1]) * aby + (p.z - a[2]) * abz) / (abx * abx + aby * aby + abz * abz)));
  return Math.hypot(p.x - a[0] - abx * t, p.y - a[1] - aby * t, p.z - a[2] - abz * t);
}

const lerpStep = (v: number, a: number, b: number, fa: number, fb: number): number => fa + (fb - fa) * smoothstep(a, b, v);

/**
 * The body grid's cell size by axis, m: fine at the head (x > 3.3), the hands (x 2.45-2.95) and the toes (y < 0.4),
 * coarse along the tail. `k` scales it (tests use a coarse build).
 */
export function heroSpacing(k = 1): GridSpacing {
  return {
    x: (v) => k * (v > 3.3 ? 0.024 : v > 2.45 && v < 2.95 ? 0.022 : lerpStep(v, -2.6, -0.8, 0.085, 0.048)),
    y: (v) => k * (v < 0.4 ? 0.02 : v > 2.85 ? 0.034 : 0.05),
    z: (v) => k * (Math.abs(v) < 0.55 ? 0.036 : 0.046),
  };
}

/** Build the close-up tier: the sculpted body, the lower jaw and the teeth. */
export function buildTyrannosaurusHero(k = 1): BuiltLod & { samples: number } {
  const mesh = new RigMesh();
  const body = meshSculpt(tyrannosaurusHeroField(), [-7.45, -0.03, -1.3], [5.25, 4.1, 1.3], heroSpacing(k));
  mesh.addMesh(
    body.positions,
    body.normals,
    body.index,
    (info, out) => {
      const tag = info.u;
      const p = info.p;
      const side = p.z >= 0 ? 1 : -1;
      if (tag === T.leg || tag === T.toe || tag === T.claw) {
        const s = legCoord(p, tag);
        out.bone = side > 0 ? BONE.legHR : BONE.legHL;
        out.w = 0.3 + 0.7 * smoothstep(0, 0.7, s);
        out.limb = s;
        let c = mixRGB(BACK, FLANK, 0.5 + 0.3 * smoothstep(0.3, -0.5, info.n.y));
        c = mixRGB(c, BELLY, 0.35 * smoothstep(0.2, -0.6, info.n.z * side));
        c = scaleRGB(c, 0.82 + 0.36 * mottle(p, 0.14, 21));
        // The thigh's top wears the flank's colours, so the skin does not change colour where the leg joins.
        const hipBlend = smoothstep(1.2, 0.3, s);
        if (hipBlend > 0) c = mixRGB(c, bodyColour(p, info.n, SECTION.at(p.x, 3), spineY(p.x), 1), hipBlend);
        // Scutes on the top of the toes and metatarsus are darker; the pads under them paler.
        if (tag === T.toe) c = info.n.y < -0.3 ? PAD : scaleRGB(c, 0.8);
        if (tag === T.claw) c = scaleRGB(CLAW, 0.9 + 0.3 * smoothstep(0.0, 0.1, p.y));
        out.color = clampAlbedo(c);
        // Scale size: big scutes over the toes, fine under the pads, keratin claws nearly smooth.
        out.skin = tag === T.claw ? 0.003 : tag === T.toe ? (info.n.y < -0.3 ? 0.007 : 0.018) : 0.013;
        return;
      }
      if (tag === T.arm || tag === T.handClaw) {
        const s = armCoord(p);
        out.bone = side > 0 ? BONE.legFR : BONE.legFL;
        out.w = 0.4 + 0.6 * smoothstep(0, 0.2, s);
        out.limb = s;
        const sy = spineY(Math.min(5, Math.max(-7.3, p.x)));
        const c = tag === T.handClaw ? CLAW : scaleRGB(bodyColour(p, info.n, SECTION.at(p.x, 3), sy, 1), 0.9);
        out.color = clampAlbedo(c);
        out.skin = tag === T.handClaw ? 0.003 : 0.009;
        return;
      }
      const x = p.x;
      if (x < 0) chainWeight(-x, BONE.root, SPINE_JOINTS_TAIL.map((j) => ({ ...j, at: -j.at })), out);
      else chainWeight(x, BONE.root, SPINE_JOINTS_FRONT, out);
      // Flank skin over the thigh moves a little with the leg (the thigh's own skin starts at weight 0.3).
      if (tag === T.body && x > -0.9 && x < 1.0 && p.y < 3.35) {
        const r = segDist(p, [HIP[0], HIP[1], HIP[2] * side], [KNEE[0], KNEE[1], KNEE[2] * side]);
        const w = 0.3 * smoothstep(0.95, 0.5, r);
        if (w > 0.01) {
          out.bone = side > 0 ? BONE.legHR : BONE.legHL;
          out.w = w;
          out.limb = 0;
        }
      }
      const sy = spineY(Math.min(5, Math.max(-7.3, x)));
      if (tag === T.eye) {
        // Iris, with a dark slit-free pupil toward the front.
        const fwd = smoothstep(0.3, 0.9, info.n.x * 0.6 + Math.abs(info.n.z) * 0.8);
        out.color = clampAlbedo(mixRGB(EYE_IRIS, EYE, fwd));
        out.skin = 0;
        return;
      }
      let c = bodyColour(p, info.n, tag === T.skull ? 0.4 : SECTION.at(Math.max(-7.3, Math.min(5, x)), 3), sy, 1);
      // Scale size: larger on the back and tail, finer on the belly and the neck's folds.
      out.skin = 0.009 + 0.007 * smoothstep(-0.5, 0.5, info.n.y);
      if (tag === T.skull || x > 3.5) {
        const top = SKULL.at(Math.min(5.02, Math.max(3.3, x)), 1);
        const lip = SKULL.at(Math.min(5.02, Math.max(3.3, x)), 2);
        // Rough dark skin over the bosses and the brow, in coarse scales (the face is seen from a few metres, where
        // fine ones are below a pixel); lips darker along the mouth line; the palate is mouth lining.
        const brow = smoothstep(top - 0.16, top - 0.02, p.y) * smoothstep(3.7, 3.95, x) * smoothstep(4.35, 4.1, x);
        c = mixRGB(c, scaleRGB(BROW, 0.7 + 0.6 * mottle(p, 0.04, 13)), 0.8 * brow);
        const lipBand = smoothstep(lip + 0.09, lip + 0.02, p.y) * smoothstep(3.75, 3.9, x);
        c = mixRGB(c, LIP, 0.7 * lipBand);
        out.skin = 0.012 + 0.006 * brow;
        if (info.n.y < -0.55 && p.y < lip + 0.08 && Math.abs(p.z) < SKULL.at(Math.min(5.02, Math.max(3.3, x)), 3) - 0.05 && x > 3.75) {
          c = MOUTH;
          out.skin = 0;
        }
      }
      out.color = clampAlbedo(c);
    },
    body.tags,
  );

  // The lower jaw: rigid on the jaw bone (weighted toward the head near the joint, as LOD0's).
  const jaw = meshSculpt(tyrannosaurusJawField(), [3.25, 2.72, -0.5], [5.1, 3.22, 0.5], 0.026 * k);
  mesh.addMesh(
    jaw.positions,
    jaw.normals,
    jaw.index,
    (info, out) => {
      const p = info.p;
      const x = p.x;
      out.bone = BONE.jaw;
      out.w = smoothstep(JAW_PIVOT[0] - 0.15, JAW_PIVOT[0] + 0.12, x);
      const w = JAW.at(Math.min(JAW_X1, Math.max(JAW_X0, x)), 3);
      const top = JAW.at(Math.min(JAW_X1, Math.max(JAW_X0, x)), 1);
      let c: RGB;
      if (info.u === T.tongue) c = scaleRGB(MOUTH, 1.25);
      else if (Math.abs(p.z) < w - 0.04 && p.y > top - 0.06) c = MOUTH;
      else if (p.y > top - 0.06) c = LIP;
      else c = scaleRGB(mixRGB(BELLY, FLANK, smoothstep(-0.5, 0.2, info.n.y) * 0.6), 0.8 + 0.4 * mottle(p, 0.1, 17));
      out.color = clampAlbedo(c);
      const wet = info.u === T.tongue || (Math.abs(p.z) < w - 0.04 && p.y > top - 0.06);
      out.skin = wet ? 0 : p.y > top - 0.06 ? 0.006 : 0.009;
    },
    jaw.tags,
  );

  // Teeth: recurved, D-sectioned crowns; the upper row's tips show below the lips, the lower row sits inside the
  // upper jaw until the mouth opens.
  const tooth = (root: Vec3, tip: Vec3, r: number, bone: number, rows: number, cols: number): void => {
    const mid: Vec3 = [(root[0] + tip[0]) / 2 - 0.012, (root[1] + tip[1]) / 2, (root[2] + tip[2]) / 2];
    const path = new RigPath([root, mid, tip]);
    mesh.add(capSweep(tubeSpec(path, (t) => [r * (1 - 0.85 * t), r * 1.35 * (1 - 0.85 * t)], rows, cols)), (info, out) => {
      out.bone = bone;
      out.w = 1;
      out.color = clampAlbedo(scaleRGB(mixRGB(TEETH, [0.085, 0.07, 0.045], 0.65 - 0.4 * info.u), 0.85));
      out.skin = 0;
    });
  };
  for (const s of [1, -1]) {
    for (let i = 0; i < 12; i++) {
      const x = 3.92 + (i / 11) * 0.98;
      const lip = SKULL.at(x, 2);
      const z = (SKULL.at(x, 3) - 0.045) * s;
      // Largest in the middle of the maxilla (~x 4.3), smaller fore and aft.
      const big = (0.55 + 0.45 * Math.exp(-(((x - 4.3) / 0.3) ** 2))) * (0.8 + 0.4 * valueNoise(i * 1.7, s, 3, 41));
      // Lipped (Cullen et al. 2023): only the tips of some of the largest crowns clear the lips, unevenly (teeth
      // were shed and replaced, so neighbours differ in height).
      const show = big > 0.85 && valueNoise(i * 2.3, s * 5, 1, 47) > 0.45 ? 0.018 * big : -0.006;
      tooth([x, lip + 0.07, z], [x - 0.015, lip - show, z * 0.985], 0.024 * big, BONE.head, 4, 6);
    }
    for (let i = 0; i < 11; i++) {
      const x = 3.95 + (i / 10) * 0.95;
      const top = JAW.at(x, 1);
      const z = (JAW.at(x, 3) - 0.035) * s;
      // Uneven: replacement teeth come in at every height, and a gap where one has just been shed.
      const jitter = valueNoise(i * 2.9, s * 3, 7, 43);
      if (jitter < 0.18) continue;
      const big = (0.6 + 0.4 * Math.exp(-(((x - 4.25) / 0.3) ** 2))) * (0.55 + 0.75 * jitter);
      const lean = 0.02 * (valueNoise(i * 1.7, s, 9, 44) - 0.5);
      tooth([x, top - 0.04, z], [x - 0.014 + lean, top + 0.075 * big, z * 0.97], 0.016 * big, BONE.jaw, 4, 6);
    }
  }

  return { geometry: mesh.build(), triangles: mesh.triangles, samples: body.samples + jaw.samples };
}
