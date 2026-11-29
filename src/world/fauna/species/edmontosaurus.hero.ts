// Edmontosaurus annectens, close-up tier ("hero"): a sculpted skin (sculpt.ts) for the nearest animals, so a pilot
// who lands beside the herd sees a hadrosaur rather than a lofted tube. The long, low skull, the broad, flat
// keratinous bill that overhangs the lower beak, the big circumnarial hollow with the nostril at its front, the eye
// under a brow ridge, the fleshy cheeks over the dental batteries and the deep jaw behind them; a separate lower jaw
// (the chew opens it) with the mouth lining; a low fleshy ridge down the neck and back (the 2025 "mummies"); heavy
// thighs, the calf, the three hoofed toes of the hind foot with a heel pad; the slender forelimbs with the hoofed
// "mitten" of the hand and the little free fifth finger.
//
// It is the same animal as the lofted tiers (edmontosaurus.ts): the same spine, joints and pivots, and its vertices
// carry the same rig attributes (bone, weight, limb coordinate) by the same rules, so the hadrosaur pose animates it
// unchanged and the switch to LOD0 does not move the silhouette.
//
// Region tags (sculpt primitives) select the attribute rule and the colour.

import * as THREE from 'three';
import { chainWeight, clampAlbedo, mixRGB, mottle, Profile, RigMesh, RigPath, scaleRGB, smoothstep, valueNoise, type BuiltLod, type RGB, type Vec3 } from '../rig';
import { chain, ellipsoid, loftX, meshSculpt, roundCone, Sculpt, type GridSpacing, type SdfPrim, type V3 } from '../sculpt';
import { BONE } from '../types';
import { BACK, BELLY, BILL, bodyColour, FORE, HIND, HIP, HOOF, SECTION, SHOULDER, SPINE, SPINE_JOINTS_FRONT, SPINE_JOINTS_TAIL } from './edmontosaurus';

const T = { body: 1, skull: 2, eye: 3, leg: 4, toe: 5, hoof: 6, arm: 7, hand: 8, jaw: 9, handHoof: 10, crest: 11 } as const;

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

// Skull (no lower jaw): station x, top, the lip line (lower edge of the upper jaw), half-width, section exponent.
// A long, low skull (~1.3 m), tallest over the orbits and the jaw muscles, the snout narrowing ahead of the eyes and
// then flaring into the broad, flat bill.
const SKULL = new Profile([
  [4.3, 3.0, 2.53, 0.21, 2.2],
  [4.42, 3.045, 2.5, 0.255, 2.3],
  [4.58, 3.045, 2.47, 0.275, 2.4],
  [4.74, 2.99, 2.445, 0.255, 2.6],
  [4.92, 2.88, 2.415, 0.205, 2.8],
  [5.1, 2.745, 2.385, 0.175, 2.8],
  [5.26, 2.625, 2.355, 0.18, 2.8],
  [5.4, 2.535, 2.325, 0.205, 2.8],
  [5.52, 2.46, 2.295, 0.22, 2.7],
  [5.62, 2.395, 2.28, 0.215, 2.8],
  [5.68, 2.36, 2.282, 0.19, 2.8],
  [5.72, 2.335, 2.29, 0.13, 2.5],
]);
const SKULL_X0 = 4.3;
const SKULL_X1 = 5.72;
// Lower jaw: station x, top (inside the upper jaw when shut), bottom, half-width (inside the upper's rim).
const JAW = new Profile([
  [4.4, 2.6, 2.44, 0.17],
  [4.55, 2.58, 2.33, 0.2],
  [4.75, 2.55, 2.295, 0.18],
  [5.0, 2.5, 2.285, 0.145],
  [5.25, 2.43, 2.275, 0.13],
  [5.45, 2.37, 2.26, 0.15],
  [5.6, 2.33, 2.255, 0.16],
  [5.66, 2.315, 2.262, 0.14],
  [5.69, 2.305, 2.27, 0.09],
]);
const JAW_X0 = 4.4;
const JAW_X1 = 5.69;
/** The jaw's pivot (edmontosaurusPivots BONE.jaw). */
const JAW_PIVOT: Vec3 = [4.55, 2.6, 0];

const cl = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Skull section at x: [cy, w, top, bot, eTop, eBot]: a rounded crown over boxy cheeks that come down to the lip. */
function skullSec(x: number): number[] {
  const top = SKULL.at(x, 1);
  const lip = SKULL.at(x, 2);
  const cy = lip + 0.32 * (top - lip);
  return [cy, SKULL.at(x, 3), top - cy, cy - lip, SKULL.at(x, 4), 4.2];
}

/**
 * loftX (sculpt.ts) with separate superellipse exponents above and below the centre (sec: [cy, w, top, bot, eTop,
 * eBot]): the skull's sides stay nearly vertical down to the lip, so the upper jaw's rim covers the lower jaw.
 */
function loftX2(x0: number, x1: number, sec: (x: number) => readonly number[], lo: V3, hi: V3, tag: number, k = 0): SdfPrim {
  return {
    d(x, y, z) {
      const xc = cl(x, x0, x1);
      const s = sec(xc);
      const dy = y - s[0];
      const ry = dy > 0 ? s[2] : s[3];
      const e = dy > 0 ? s[4] : s[5];
      const px = z / s[1];
      const py = dy / ry;
      const f = (Math.abs(px) ** e + Math.abs(py) ** e) ** (1 / e);
      const L = Math.sqrt(z * z + dy * dy);
      const d2 = f < 1e-9 ? -Math.min(s[1], ry) : ((f - 1) * L) / f;
      const dx = Math.abs(x - xc);
      if (dx === 0) return d2;
      return d2 > 0 ? Math.hypot(d2, dx) : Math.max(d2, dx);
    },
    lo,
    hi,
    k,
    op: 'add',
    tag,
  };
}

/** Trunk, tail and neck section at x, from the lofted tiers' SECTION; the neck ends inside the back of the skull. */
function trunkSec(x: number): number[] {
  const sy = spineY(x);
  let w = SECTION.at(x, 1);
  let top = SECTION.at(x, 2);
  let bot = SECTION.at(x, 3);
  if (x > 4.1) {
    const f = smoothstep(4.1, 4.4, x);
    const sx = cl(x, SKULL_X0, SKULL_X1);
    w = Math.min(w, w + (SKULL.at(sx, 3) - 0.07 - w) * f);
    top = Math.min(top, top + (SKULL.at(sx, 1) - 0.09 - sy - top) * f);
    // The throat tucks in above the back of the lower jaw (the jaw is its own surface).
    const jb = JAW.at(cl(x, JAW_X0, JAW_X1), 2) + 0.06;
    bot = Math.min(bot, bot + (sy - jb - bot) * f);
  }
  return [sy, w, top, bot, SECTION.at(x, 4)];
}

const mirrorZ = (p: V3, s: number): V3 => [p[0], p[1], p[2] * s];

/** One side's legs, feet, arm and hand (s = +1 right, -1 left). */
function limbs(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  const out: SdfPrim[] = [];
  const knee = HIND[2];
  const shin = HIND[3];
  const ankle = HIND[4];
  const ball = HIND[5];
  // Thigh: the femur's round cone in the big thigh muscles (the caudofemoralis bulges behind toward the tail base).
  out.push(roundCone(m(HIP), m(knee), 0.46, 0.22, T.leg, 0.3));
  out.push(ellipsoid(m([0.22, 2.25, 0.74]), [0.46, 0.62, 0.3], T.leg, 0.2));
  out.push(ellipsoid(m([-0.32, 2.45, 0.6]), [0.55, 0.42, 0.3], T.leg, 0.25));
  // Knee and shin, with the calf behind the upper shin.
  out.push(roundCone(m(knee), m(shin), 0.2, 0.15, T.leg, 0.08));
  out.push(roundCone(m(shin), m(ankle), 0.15, 0.11, T.leg, 0.06));
  out.push(roundCone(m([0.34, 1.3, 0.66]), m([0.06, 0.82, 0.64]), 0.17, 0.1, T.leg, 0.1));
  // Ankle and the stout metatarsus to the ball of the foot.
  out.push(roundCone(m(ankle), m(ball), 0.11, 0.095, T.leg, 0.04));
  // The heel pad under the ball, the fleshy sole behind the toes.
  out.push(ellipsoid(m([ball[0] + 0.02, 0.07, ball[2]]), [0.13, 0.065, 0.12], T.toe, 0.05));
  // Toes II (inner), III (middle), IV (outer): short, broad, ending in flat, rounded hooves.
  const toe = (dir: number, len: number, r0: number, dz: number): void => {
    const c = Math.cos(dir);
    const sn = Math.sin(dir);
    const x0 = ball[0] + 0.04;
    const z0 = ball[2] + dz;
    const pt = (f: number, y: number): V3 => m([x0 + c * len * f, y, z0 + sn * len * f]);
    out.push(...chain([pt(0, 0.085), pt(0.45, 0.06), pt(0.75, 0.05)], [r0, r0 * 0.86, r0 * 0.78], T.toe, 0.05, 0.03));
    // The hoof: a broad, flat, rounded ungual, wider than the toe (Sereno et al. 2025's hoofed hind feet).
    out.push(ellipsoid(pt(0.9, 0.042), [0.075, 0.042, r0 * 1.12], T.hoof, 0.025));
  };
  toe(0, 0.34, 0.06, 0);
  toe(-0.42, 0.27, 0.055, -0.05);
  toe(0.42, 0.28, 0.055, 0.05);
  // Arm: the shoulder muscles into the chest, the upper arm, the slender forearm.
  const sh = FORE[0];
  const elbow = FORE[2];
  const wrist = FORE[4];
  const hand = FORE[5];
  const tip = FORE[6];
  out.push(ellipsoid(m([2.55, 2.05, 0.5]), [0.3, 0.32, 0.2], T.arm, 0.18));
  out.push(roundCone(m(sh), m(elbow), 0.15, 0.09, T.arm, 0.12));
  out.push(roundCone(m(elbow), m(FORE[3]), 0.095, 0.07, T.arm, 0.03));
  out.push(roundCone(m(FORE[3]), m(wrist), 0.07, 0.06, T.arm, 0.02));
  // The long metacarpals bound in one fleshy "mitten" (digits II-IV) on hoof-like nails; digit V free, behind.
  out.push(roundCone(m(wrist), m([hand[0] + 0.01, hand[1] + 0.03, hand[2]]), 0.06, 0.07, T.hand, 0.02));
  out.push(ellipsoid(m([hand[0] + 0.05, 0.055, hand[2]]), [0.11, 0.055, 0.085], T.hand, 0.04));
  out.push(ellipsoid(m([tip[0] + 0.035, 0.032, tip[2] - 0.035]), [0.045, 0.032, 0.035], T.handHoof, 0.015));
  out.push(ellipsoid(m([tip[0] + 0.05, 0.032, tip[2] + 0.01]), [0.05, 0.032, 0.038], T.handHoof, 0.015));
  out.push(ellipsoid(m([tip[0] + 0.03, 0.032, tip[2] + 0.055]), [0.042, 0.03, 0.032], T.handHoof, 0.015));
  out.push(...chain([m([hand[0] - 0.02, 0.2, hand[2] + 0.05]), m([hand[0] - 0.05, 0.1, hand[2] + 0.09]), m([hand[0] - 0.04, 0.04, hand[2] + 0.11])], [0.035, 0.028, 0.02], T.hand, 0.03, 0.01));
  return out;
}

/** Head features of one side: orbit, eye, brow, cheeks, jaw muscles, the circumnarial hollow and the nostril. */
function headSide(s: number): SdfPrim[] {
  const m = (p: V3): V3 => mirrorZ(p, s);
  return [
    // The jaw muscles behind the orbit and the cheek over the maxillary teeth (the dental battery under it).
    ellipsoid(m([4.47, 2.78, 0.2]), [0.12, 0.2, 0.08], T.skull, 0.08),
    ellipsoid(m([4.8, 2.6, 0.19]), [0.26, 0.085, 0.05], T.skull, 0.08),
    // The brow ridge over the eye.
    ellipsoid(m([4.6, 2.955, 0.22]), [0.11, 0.028, 0.05], T.skull, 0.05),
    // The orbit, carved, then the eye in it (large, looking sideways).
    ellipsoid(m([4.6, 2.865, 0.3]), [0.072, 0.06, 0.07], T.skull, 0.03, 'sub'),
    ellipsoid(m([4.6, 2.862, 0.224]), [0.047, 0.045, 0.046], T.eye, 0),
    // The circumnarial depression: a long, shallow hollow down the side of the snout ahead of the eye.
    roundCone(m([4.97, 2.71, 0.255]), m([5.39, 2.45, 0.285]), 0.075, 0.1, T.skull, 0.04, 'sub'),
    // The nostril at its front.
    ellipsoid(m([5.41, 2.43, 0.19]), [0.06, 0.028, 0.03], T.skull, 0.015, 'sub'),
  ];
}

/** The low fleshy crest down the neck and back midline (Sereno et al. 2025), fading out along the tail. */
function crest(): SdfPrim[] {
  const xs = [4.15, 3.6, 3.0, 2.2, 1.2, 0.2, -0.8, -1.8, -2.8, -3.8];
  const pts: V3[] = xs.map((x) => [x, spineY(x) + SECTION.at(x, 2) - 0.015, 0]);
  const radii = xs.map((x) => 0.034 * smoothstep(-4.0, -1.0, x) * smoothstep(4.25, 3.6, x) + 0.006);
  return chain(pts, radii, T.crest, 0.035, 0.03);
}

/** Skin relief at the mesh scale: neck folds and the bill's grain (finer scales are the material's). */
function relief(x: number, y: number, z: number, tag: number): number {
  if (tag === T.body && x > 2.9 && x < 4.3) {
    // Transverse folds on the neck's underside and sides.
    const side = smoothstep(spineY(x) + 0.1, spineY(x) - 0.3, y);
    return -0.005 * side * Math.sin(x * 34 + 3 * valueNoise(x * 2, y * 2, z * 2, 5)) * smoothstep(2.9, 3.2, x) * smoothstep(4.3, 4.0, x);
  }
  if (tag === T.skull && x > 5.15) return -0.003 * (valueNoise(x * 6, y * 40, z * 40, 9) - 0.5);
  return 0;
}

let bodyField: Sculpt | null = null;
let jawField: Sculpt | null = null;

/** The body field: trunk, tail and neck, the skull and its features, the crest, the limbs. */
export function edmontosaurusHeroField(): Sculpt {
  if (bodyField) return bodyField;
  const prims: SdfPrim[] = [loftX(-5.95, 4.55, trunkSec, [-6.05, 1.6, -1.0], [4.7, 3.75, 1.0], T.body, 0)];
  prims.push(loftX2(SKULL_X0, SKULL_X1, skullSec, [4.1, 2.2, -0.35], [5.85, 3.1, 0.35], T.skull, 0.22));
  prims.push(...headSide(1), ...headSide(-1));
  prims.push(...crest());
  prims.push(...limbs(1), ...limbs(-1));
  bodyField = new Sculpt(prims, relief);
  return bodyField;
}

/** The lower jaw field: the dentary with the predentary beak and the mouth floor. */
export function edmontosaurusJawField(): Sculpt {
  if (jawField) return jawField;
  const sec = (x: number): number[] => {
    const top = JAW.at(x, 1);
    const bot = JAW.at(x, 2);
    // Widest just under the upper jaw's rim, the sides converging to the chin below (the dentaries' V).
    const cy = top - 0.22 * (top - bot);
    return [cy, JAW.at(x, 3), top - cy, cy - bot, 2.3];
  };
  const prims: SdfPrim[] = [loftX(JAW_X0, JAW_X1, sec, [4.25, 2.2, -0.3], [5.8, 2.65, 0.3], T.jaw, 0)];
  // The mouth floor between the tooth rows.
  prims.push(ellipsoid([5.0, 2.52, 0], [0.55, 0.06, 0.1], T.jaw, 0.04, 'sub'));
  jawField = new Sculpt(prims);
  return jawField;
}

/** A limb path sampled for limb coordinates (arc length from the top; side view). */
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
const hindSamples = samplePath(HIND);
const foreSamples = samplePath(FORE);

/** Limb coordinate: the arc length of the nearest rest-path point (side view: every limb rotation is about z). */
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

const EYE: RGB = [0.022, 0.016, 0.01];
const IRIS: RGB = [0.09, 0.06, 0.02];
const MOUTH: RGB = [0.11, 0.045, 0.04];
const LIP: RGB = [0.045, 0.04, 0.033];

/** Distance from p to the segment a-b (3D). */
function segDist(p: THREE.Vector3, a: Vec3, b: Vec3): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const t = Math.min(1, Math.max(0, ((p.x - a[0]) * abx + (p.y - a[1]) * aby + (p.z - a[2]) * abz) / (abx * abx + aby * aby + abz * abz)));
  return Math.hypot(p.x - a[0] - abx * t, p.y - a[1] - aby * t, p.z - a[2] - abz * t);
}

/**
 * The body grid's cell size by axis, m: fine at the head (x > 4.25), the hands (x 2.4-3.0) and the feet (y < 0.4),
 * coarse along the tail. `k` scales it (tests use a coarse build).
 */
export function heroSpacing(k = 1): GridSpacing {
  return {
    x: (v) => k * (v > 4.25 ? 0.022 : v > 2.4 && v < 3.0 ? 0.024 : lerp(0.085, 0.048, smoothstep(-3.2, -1.2, v))),
    y: (v) => k * (v < 0.4 ? 0.02 : v > 2.2 && v < 3.1 ? 0.034 : 0.05),
    z: (v) => k * (Math.abs(v) < 0.4 ? 0.034 : 0.046),
  };
}

/** Limb colour, as the lofted limbs (edmontosaurus.ts), blended into the body's colours where the limb joins it. */
function limbColour(p: THREE.Vector3, n: THREE.Vector3, side: number, join: number): RGB {
  let c = mixRGB(BACK, BELLY, 0.25 + 0.3 * smoothstep(0.2, -0.6, n.y));
  c = scaleRGB(c, 0.85 + 0.3 * mottle(p, 0.2, 11));
  c = scaleRGB(c, 1 - 0.25 * smoothstep(0.2, -0.6, n.z * side));
  if (join > 0) c = mixRGB(c, bodyColour(p, n, SECTION.at(p.x, 3), spineY(p.x)), join);
  return c;
}

/** Build the close-up tier: the sculpted body and the lower jaw. */
export function buildEdmontosaurusHero(k = 1): BuiltLod & { samples: number } {
  const mesh = new RigMesh();
  const body = meshSculpt(edmontosaurusHeroField(), [-6.05, -0.03, -1.3], [5.85, 3.8, 1.3], heroSpacing(k));
  mesh.addMesh(
    body.positions,
    body.normals,
    body.index,
    (info, out) => {
      const tag = info.u;
      const p = info.p;
      const side = p.z >= 0 ? 1 : -1;
      if (tag === T.leg || tag === T.toe || tag === T.hoof) {
        // As the lofted hind limb: the bone, the weight blending into the hip, the limb coordinate.
        const s = limbCoord(p, hindSamples);
        out.bone = side > 0 ? BONE.legHR : BONE.legHL;
        out.w = 0.35 + 0.65 * smoothstep(0, 0.55, s);
        out.limb = s;
        let c = limbColour(p, info.n, side, smoothstep(1.1, 0.35, s));
        if (tag === T.toe) c = info.n.y < -0.3 ? scaleRGB(BELLY, 0.45) : scaleRGB(c, 0.8);
        if (tag === T.hoof) c = scaleRGB(HOOF, 0.9 + 0.4 * smoothstep(0.0, 0.08, p.y));
        out.color = clampAlbedo(c);
        out.skin = tag === T.hoof ? 0.003 : tag === T.toe ? (info.n.y < -0.3 ? 0.005 : 0.009) : 0.008;
        return;
      }
      if (tag === T.arm || tag === T.hand || tag === T.handHoof) {
        const s = limbCoord(p, foreSamples);
        out.bone = side > 0 ? BONE.legFR : BONE.legFL;
        out.w = 0.35 + 0.65 * smoothstep(0, 0.55, s);
        out.limb = s;
        let c = limbColour(p, info.n, side, smoothstep(0.7, 0.2, s));
        if (tag === T.hand) c = scaleRGB(c, 0.85);
        if (tag === T.handHoof) c = scaleRGB(HOOF, 1.1);
        out.color = clampAlbedo(c);
        out.skin = tag === T.handHoof ? 0.003 : tag === T.hand ? 0.006 : 0.007;
        return;
      }
      const x = p.x;
      if (x < 0) chainWeight(-x, BONE.root, SPINE_JOINTS_TAIL.map((j) => ({ ...j, at: -j.at })), out);
      else chainWeight(x, BONE.root, SPINE_JOINTS_FRONT, out);
      // Flank skin over the thigh and the shoulder moves a little with the limb (the limbs' own skin starts at 0.35).
      if (x > -1.0 && x < 1.1 && p.y < 3.3) {
        const r = segDist(p, [HIP[0], HIP[1], HIP[2] * side], [HIND[2][0], HIND[2][1], HIND[2][2] * side]);
        const w = 0.3 * smoothstep(0.95, 0.5, r);
        if (w > 0.01) {
          out.bone = side > 0 ? BONE.legHR : BONE.legHL;
          out.w = w;
          out.limb = 0;
        }
      }
      if (x > 2.0 && x < 3.1 && p.y < 2.6) {
        const r = Math.hypot(p.x - SHOULDER[0], p.y - SHOULDER[1], Math.abs(p.z) - SHOULDER[2]);
        const w = 0.3 * smoothstep(0.45, 0.2, r);
        if (w > 0.01) {
          out.bone = side > 0 ? BONE.legFR : BONE.legFL;
          out.w = w;
          out.limb = 0;
        }
      }
      const sy = spineY(cl(x, -5.9, 5.6));
      if (tag === T.eye) {
        // A dark eye with a brown iris ring toward its rim.
        out.color = clampAlbedo(mixRGB(IRIS, EYE, smoothstep(0.55, 0.9, Math.abs(info.n.z))));
        out.skin = 0;
        return;
      }
      let c = bodyColour(p, info.n, tag === T.skull ? 0.35 : SECTION.at(cl(x, -5.95, 5.7), 3), sy);
      // Scale size: larger on the back and tail, finer on the belly, the face and the neck's folds.
      out.skin = (0.007 + 0.004 * smoothstep(-0.5, 0.5, info.n.y)) * (x > 4.2 ? 0.7 : x > 2.9 ? 0.85 : 1);
      if (tag === T.crest) {
        // The crest: a little darker, with coarser scales.
        c = scaleRGB(c, 0.8);
        out.skin = 0.013;
      }
      if (tag === T.skull || x > 4.3) {
        const sx = cl(x, SKULL_X0, SKULL_X1);
        const lip = SKULL.at(sx, 2);
        // The keratinous bill: dark, nearly smooth, with a paler cutting edge; the lip line darker behind it.
        const bill = smoothstep(5.08, 5.3, x);
        c = mixRGB(c, scaleRGB(BILL, 0.85 + 0.3 * mottle(p, 0.05, 19)), bill);
        if (bill > 0) c = mixRGB(c, scaleRGB(BILL, 1.6), smoothstep(lip + 0.035, lip + 0.005, p.y) * bill);
        c = mixRGB(c, LIP, 0.5 * smoothstep(lip + 0.035, lip + 0.008, p.y) * (1 - bill));
        out.skin = lerp(out.skin, 0.0035, bill);
        // The palate (the upper jaw's underside inside the rim) is mouth lining.
        if (info.n.y < -0.55 && p.y < lip + 0.05 && Math.abs(p.z) < SKULL.at(sx, 3) - 0.04 && x > 4.5 && x < 5.58) {
          c = MOUTH;
          out.skin = 0;
        }
      }
      out.color = clampAlbedo(c);
    },
    body.tags,
  );

  // The lower jaw: rigid on the jaw bone (weighted toward the head near the joint).
  const jaw = meshSculpt(edmontosaurusJawField(), [4.25, 2.2, -0.3], [5.8, 2.65, 0.3], 0.02 * k);
  mesh.addMesh(
    jaw.positions,
    jaw.normals,
    jaw.index,
    (info, out) => {
      const p = info.p;
      const x = p.x;
      out.bone = BONE.jaw;
      out.w = smoothstep(JAW_PIVOT[0] - 0.12, JAW_PIVOT[0] + 0.2, x);
      const jx = cl(x, JAW_X0, JAW_X1);
      const w = JAW.at(jx, 3);
      const top = JAW.at(jx, 1);
      const inside = Math.abs(p.z) < w - 0.035 && p.y > top - 0.07 && info.n.y > 0.2 && x < 5.6;
      const bill = smoothstep(5.2, 5.4, x);
      let c: RGB;
      if (inside) c = MOUTH;
      else {
        // The head's own colours (countershaded below), so the jaw does not read as a separate, paler piece.
        c = bodyColour(p, info.n, 0.35, spineY(cl(x, -5.9, 5.6)));
        // A thin dark lip where the jaw meets the upper jaw's rim (above it the jaw is hidden inside the head).
        const rim = SKULL.at(cl(x, SKULL_X0, SKULL_X1), 2);
        c = mixRGB(c, LIP, 0.6 * smoothstep(rim - 0.035, rim - 0.005, p.y) * (1 - bill));
        c = mixRGB(c, scaleRGB(BILL, 1.1), bill);
      }
      out.color = clampAlbedo(c);
      out.skin = inside ? 0 : bill > 0.5 ? 0.0035 : 0.007;
    },
    jaw.tags,
  );

  return { geometry: mesh.build(), triangles: mesh.triangles, samples: body.samples + jaw.samples };
}
