// Cloud-coupled patchy precipitation & 3D sub-cloud rain/snow curtains: shared pure-TypeScript field (for
// `localPrecipAt`, cockpit windscreen water, airframe rain audio, carburettor moisture and catchment river runoff)
// and its exact GLSL twin (`RAIN_FIELD_GLSL`, read by `CLOUD_MODEL_GLSL` to guarantee a thick, dark-based parent
// cloud directly over every rain patch and by `MARCH_FRAG` to ray-march distant 3D rain/snow shafts under clouds).
//
// Core physical invariants:
//   1. Strictly under clouds: precipitation is 0 when local cloud cover <= 0.04, 0 outside the parent cloud's
//      horizontal envelope (`cloudEnv`, which `CLOUD_MODEL_GLSL` boosts to full coverage and deeper top), and 0
//      above the precipitating cloud (`y > baseM + 0.65 * depth`).
//   2. Spatially patchy by cover: scattered/broken cover (`0.2..0.7`) produces distinct, separated passing showers
//      (`2.5..8 km` shafts) with sunlit clearings and dry fair-weather cumulus between them; overcast (`0.9..1.0`)
//      produces mesoscale rainbands with heavier cores and lighter/dry breaks.
//   3. Locked wind drift & shear slant: patches drift with `windAloftAt` at mid-cloud altitude (`uRainA.xy`) and
//      curtains lean downwind below `baseM` (`uRainA.zw`), identical on CPU and GPU at every `simTime`.

import { clamp, smoothstep } from '../../core/math';
import type { PrecipType, WeatherSettings } from '../../core/types';
import { frontOf, precipExtinctionPerM, patchyHazeShare, precipOf, precipPatchyOf, type Precip } from '../../core/weatherFields';
import { windAloftAt, type WindNE } from './windsAloft';
import { emptyFrontSample, frontalSnowShare, sampleFrontAt, type FrontSample } from './weatherFront';

/** Mesoscale cluster, shower-cell and sub-cell periods, m (shared with GLSL). */
export const SHOWER_BAND_M = 16_000;
export const SHOWER_CELL_M = 5_200;
export const SHOWER_CORE_M = 1_900;
/** Ragged curtain streak noise periods, m. */
export const CURTAIN_COARSE_M = 950;
export const CURTAIN_FINE_M = 340;
/** Virga depth below the cloud base around shower rims and leading frontal shelves, m. */
export const SHOWER_VIRGA_M = 850;
/** Maximum horizontal lean per vertical metre of fall below cloud base (`m / m`). */
export const MAX_RAIN_SLANT = 0.35;
/** Phase offset placing `(0, 0)` in a scenic sun-break with active shower shafts 3-7 km ahead along Runway 07 at `t = 0`. */
export const SHOWER_PHASE_X = 4_820;
export const SHOWER_PHASE_Z = -2_910;

const SEED_BAND = 0x3c6ef372;
const SEED_CELL = 0xa54ff53a;
const SEED_CORE = 0x510e527f;
const SEED_CURT_A = 0x9b05688c;
const SEED_CURT_B = 0x1f83d9ab;

/** 32-bit integer hash to `[0, 1)`, bit-identical to `rfHash` in GLSL. */
export function rfHash(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iz | 0, 0x165667b1) ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smoothstep bilinear value noise `0..1` at `(x, z) / period`, bit-identical to `rfNoise` in GLSL. */
export function rfNoise(x: number, z: number, period: number, seed: number): number {
  const u = x / period;
  const v = z / period;
  const iu = Math.floor(u);
  const iv = Math.floor(v);
  let fu = u - iu;
  let fv = v - iv;
  fu = fu * fu * (3 - 2 * fu);
  fv = fv * fv * (3 - 2 * fv);
  const a = rfHash(iu, iv, seed);
  const b = rfHash(iu + 1, iv, seed);
  const c = rfHash(iu, iv + 1, seed);
  const d = rfHash(iu + 1, iv + 1, seed);
  return (a + (b - a) * fu) * (1 - fv) + (c + (d - c) * fu) * fv;
}

/** Rotated multi-octave mesoscale shower potential `0..1` at cloud-advected `(qx, qz)`. */
export function showerPotentialAt(qx: number, qz: number): number {
  const px = qx + SHOWER_PHASE_X;
  const pz = qz + SHOWER_PHASE_Z;
  // Rotate each octave so lattice axes never align.
  const b0 = rfNoise(px * 0.866 - pz * 0.5, px * 0.5 + pz * 0.866, SHOWER_BAND_M, SEED_BAND);
  const b1 = rfNoise(px * 0.6 + pz * 0.8, -px * 0.8 + pz * 0.6, SHOWER_CELL_M, SEED_CELL);
  const b2 = rfNoise(px * 0.94 - pz * 0.34, px * 0.34 + pz * 0.94, SHOWER_CORE_M, SEED_CORE);
  const raw = 0.48 * b0 + 0.36 * b1 + 0.16 * b2;
  return smoothstep(0.2, 0.8, raw);
}

/** Threshold `0..1` on `showerPotentialAt` above which a cloud cluster precipitates for a local `cover` (`0..1`). */
export function showerThresholdForCover(cover: number): number {
  // cover 0.1 -> thr 0.90 (tiny isolated showers); cover 0.5 -> thr 0.64 (~24% rain area); cover 1.0 -> thr 0.28 (~74% banded rain).
  return 0.96 - 0.68 * Math.pow(clamp(cover, 0, 1), 0.85);
}

/**
 * Peak rate of a shower's core over the set rate: 1.75 for separate showers, falling to 1.05 as the cover closes, where
 * the rain is a sheet and the set rate is what falls.
 */
export const showerPeakForCover = (cover: number): number => 1.75 - 0.7 * smoothstep(0.6, 0.95, cover);

export interface RainDrift {
  driftX: number;
  driftZ: number;
  slantX: number;
  slantZ: number;
}

const _wind: WindNE = { north: 0, east: 0 };
const _precip: Precip = { type: 'none', rateMmH: 0 };
const _front: FrontSample = emptyFrontSample();
const _drift: RainDrift = { driftX: 0, driftZ: 0, slantX: 0, slantZ: 0 };

/** Analytic low-cloud drift offset and sub-cloud wind-shear slant at simulation time `t` (s). */
export function rainDriftAt(w: WeatherSettings, t: number, out: RainDrift): RainDrift {
  const base = Math.min(w.cloudBaseM, w.cloudTopM - 100);
  const top = Math.max(w.cloudTopM, base + 100);
  const low = windAloftAt(w, 0.5 * (base + top), _wind);
  const vx = low.east;
  const vz = -low.north;
  out.driftX = -vx * t;
  out.driftZ = -vz * t;
  const speed = Math.hypot(vx, vz);
  // Raindrops (~7 m/s fall) lean downwind; cap slant at MAX_RAIN_SLANT (~20 deg) so curtains stay coherent.
  const k = speed > 1e-3 ? Math.min(MAX_RAIN_SLANT, speed * 0.03) / speed : 0;
  out.slantX = vx * k;
  out.slantZ = vz * k;
  return out;
}

export interface SpatialPrecipSample {
  type: PrecipType;
  rateMmH: number;
  extinctionPerM: number;
  /** Parent cloud coverage boost `0..1` at cloud base (for diagnostics/tests verifying rain is strictly under cloud). */
  cloudEnvelope: number;
}

/**
 * Evaluate cloud-coupled patchy precipitation and/or synoptic frontal precipitation at NED `(north, east)`, `altM` MSL,
 * simulation time `t` (s), written into `out`.
 */
export function spatialPrecipAt(w: WeatherSettings, t: number, north: number, east: number, altM: number, out: SpatialPrecipSample): SpatialPrecipSample {
  const front = frontOf(w);
  const patchy = precipPatchyOf(w);
  const p = precipOf(w, _precip);
  if (!front && (!patchy || p.rateMmH <= 0)) {
    out.type = p.type;
    out.rateMmH = p.rateMmH;
    out.extinctionPerM = precipExtinctionPerM(p.type, p.rateMmH);
    out.cloudEnvelope = p.rateMmH > 0 ? 1 : 0;
    return out;
  }

  const x = east;
  const z = -north;
  const drift = rainDriftAt(w, t, _drift);

  // First evaluate local cloud base, top and cover at `(x, z)` (slanted upwind to cloud base if below base).
  let localCover = clamp(w.cloudCover, 0, 1);
  let localBase = Math.min(w.cloudBaseM, w.cloudTopM - 100);
  let localTop = Math.max(w.cloudTopM, localBase + 100);
  let frontPot = 0;
  let frontVirga = 0;
  let frontType: PrecipType = 'none';

  if (front) {
    // First pass at `(north, east)` gives local base; refine at slanted cloud-base foot so leaning frontal curtains line up with the wall above.
    sampleFrontAt(front, w, t, north, east, _front);
    localBase = _front.baseM;
    const below0 = Math.max(0, localBase - altM);
    if (below0 > 1) {
      const baseEast = x - drift.slantX * below0;
      const baseNorth = -(z - drift.slantZ * below0);
      sampleFrontAt(front, w, t, baseNorth, baseEast, _front);
    }
    localCover = _front.cover;
    localBase = _front.baseM;
    localTop = _front.topM;
    frontPot = _front.precipPotentialMmH;
    frontVirga = _front.precipVirga;
    frontType = _front.precipType;
  }

  // Strictly zero precipitation under clear sky (`localCover <= 0.04`) or above the precipitating cloud!
  if (localCover <= 0.04) {
    out.type = 'none';
    out.rateMmH = 0;
    out.extinctionPerM = 0;
    out.cloudEnvelope = 0;
    return out;
  }

  const depth = Math.max(100, localTop - localBase);
  const vertTop = 1 - smoothstep(localBase + 0.22 * depth, localBase + 0.65 * depth, altM);
  if (vertTop <= 0) {
    out.type = 'none';
    out.rateMmH = 0;
    out.extinctionPerM = 0;
    out.cloudEnvelope = 0;
    return out;
  }

  const below = Math.max(0, localBase - altM);
  const bx = x - drift.slantX * below;
  const bz = z - drift.slantZ * below;
  const qx = bx + drift.driftX;
  const qz = bz + drift.driftZ;

  const cn = 0.65 * rfNoise(qx, qz, CURTAIN_COARSE_M, SEED_CURT_A) + 0.35 * rfNoise(qx, qz, CURTAIN_FINE_M, SEED_CURT_B);
  const virgaVert = smoothstep(localBase - SHOWER_VIRGA_M * (0.45 + 0.8 * cn), localBase, altM);

  // 1. Patchy / shower component from `w.precipType` / `w.precipRateMmH`
  let showerRate = 0;
  let cloudEnv = 0;
  if (p.rateMmH > 0) {
    if (patchy) {
      const pot = showerPotentialAt(qx, qz);
      const thr = showerThresholdForCover(localCover);
      // Parent cloud envelope is wider (`thr - 0.14`) than the rain core (`thr`), guaranteeing every drop falls from inside a solid cloud!
      cloudEnv = smoothstep(thr - 0.14, thr + 0.02, pot);
      const raggedPot = pot + 0.05 * (2 * cn - 1);
      const core = smoothstep(thr, Math.min(0.98, thr + 0.22), raggedPot);
      const rimVirga = Math.max(0, cloudEnv - core) * virgaVert * 0.35;
      // Evaporative fade on thin fringes far below high bases; dense cores reach the ground intact.
      const evap = 1 - 0.3 * (1 - core) * (1 - cn) * Math.min(1, below / 1800);
      showerRate = p.rateMmH * (showerPeakForCover(localCover) * core * (0.72 + 0.56 * cn) + rimVirga) * evap * vertTop;
    } else {
      // Uniform stratiform setting combined with a front: still vanishes above the cloud top and in post-frontal clearings!
      const coverGate = smoothstep(0.2, 0.65, localCover);
      cloudEnv = coverGate;
      showerRate = p.rateMmH * coverGate * vertTop;
    }
  }

  // 2. Synoptic frontal rainband / nimbostratus component
  let frontalRate = 0;
  if (front && (frontPot > 0 || frontVirga > 0)) {
    const pot = showerPotentialAt(qx * 0.9 + 1300, qz * 0.9 - 700);
    // Cellular squall/rainband modulation along the front (`0.55..1.55x`), always inside the overcast frontal shield (`localCover > 0.85`).
    const bandMod = (0.55 + 1.0 * pot) * (0.75 + 0.5 * cn);
    const coverGate = smoothstep(0.55, 0.85, localCover);
    frontalRate = (frontPot * bandMod + frontVirga * virgaVert * 1.4) * coverGate * vertTop;
    cloudEnv = Math.max(cloudEnv, coverGate * smoothstep(0, 0.5, frontPot + frontVirga));
  }

  const totalRate = clamp(showerRate + frontalRate, 0, 120);
  if (totalRate <= 0.01) {
    out.type = 'none';
    out.rateMmH = 0;
    out.extinctionPerM = 0;
    out.cloudEnvelope = cloudEnv;
    return out;
  }

  let chosenType: PrecipType = frontalRate >= showerRate && frontType !== 'none' ? frontType : p.type !== 'none' ? p.type : frontType;
  if (chosenType === 'none') {
    chosenType = frontalSnowShare(w.isaDeviation) > 0.5 ? 'snow' : totalRate < 0.8 ? 'drizzle' : 'rain';
  }
  out.type = chosenType;
  out.rateMmH = totalRate;
  out.extinctionPerM = precipExtinctionPerM(chosenType, totalRate);
  out.cloudEnvelope = Math.max(cloudEnv, 0.85);
  return out;
}

/** Populate `uRainA` and `uRainB` uniforms for `RAIN_FIELD_GLSL`. */
export function writeRainUniforms(
  w: WeatherSettings,
  simTime: number,
  frontActive: boolean,
  uRainA: { set(x: number, y: number, z: number, w: number): unknown },
  uRainB: { set(x: number, y: number, z: number, w: number): unknown },
): void {
  const p = precipOf(w, _precip);
  const patchy = precipPatchyOf(w) && p.rateMmH > 0;
  const curtainOn = patchy || frontActive || (p.rateMmH > 0 && clamp(w.cloudCover, 0, 1) > 0.04);
  if (!curtainOn) {
    uRainA.set(0, 0, 0, 0);
    uRainB.set(0, 0, 0, 0);
    return;
  }
  const d = rainDriftAt(w, simTime, _drift);
  uRainA.set(d.driftX, d.driftZ, d.slantX, d.slantZ);
  const snowFlag = p.type === 'snow' ? 1 : p.type === 'drizzle' ? 0.3 : 0;
  // Curtain march runs for patchy showers and fronts (where distant shafts have crisp visible boundaries in clear air!).
  // Pure uniform overcast without patchy/front uses global effectiveVisibilityM as before, preserving legacy renders.
  // Under an overcast the general haze already holds a share of the shower rain (patchyHazeShare): the curtains carry the rest,
  // so that the two add up to the rain's extinction once.
  const marchCurtains = patchy && !frontActive ? 1 - patchyHazeShare(w) : patchy || frontActive ? 1 : 0;
  uRainB.set(p.rateMmH, snowFlag, patchy ? 1 : 0, marchCurtains);
}

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));
const u32 = (v: number): string => `${v >>> 0}u`;

/**
 * GLSL twin of `showerPotentialAt` and `spatialPrecipAt` for `CLOUD_MODEL_GLSL` (boosting parent cloud coverage &
 * height directly over every rain patch) and `MARCH_FRAG` (marching 3D sub-cloud rain/snow curtains).
 * Expects `WEATHER_FRONT_GLSL` to be declared before it.
 */
export const RAIN_FIELD_GLSL = /* glsl */ `
uniform vec4 uRainA;   // xy: rain drift offset (m), zw: sub-cloud shear slant per m below base
uniform vec4 uRainB;   // x: precipRateMmH, y: snowFlag (1 snow, 0.3 drizzle, 0 rain), z: patchyOn, w: curtains' share of the rain's extinction, 0 = no march

float rfHash(ivec2 c, uint seed) {
  uint h = (uint(c.x) * 0x27d4eb2du) ^ (uint(c.y) * 0x165667b1u) ^ seed;
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h ^= h >> 13u;
  h *= 0xc2b2ae35u;
  h ^= h >> 16u;
  return float(h) * (1.0 / 4294967296.0);
}

float rfNoise(vec2 p, float period, uint seed) {
  vec2 u = p / period;
  vec2 i = floor(u);
  vec2 fr = u - i;
  fr = fr * fr * (3.0 - 2.0 * fr);
  ivec2 c = ivec2(i);
  float a = rfHash(c, seed), b = rfHash(c + ivec2(1, 0), seed);
  float d0 = rfHash(c + ivec2(0, 1), seed), d1 = rfHash(c + ivec2(1, 1), seed);
  return mix(mix(a, b, fr.x), mix(d0, d1, fr.x), fr.y);
}

float showerPotentialAt(vec2 q) {
  vec2 p = q + vec2(${f(SHOWER_PHASE_X)}, ${f(SHOWER_PHASE_Z)});
  float b0 = rfNoise(vec2(p.x * 0.866 - p.y * 0.5, p.x * 0.5 + p.y * 0.866), ${f(SHOWER_BAND_M)}, ${u32(SEED_BAND)});
  float b1 = rfNoise(vec2(p.x * 0.6 + p.y * 0.8, -p.x * 0.8 + p.y * 0.6), ${f(SHOWER_CELL_M)}, ${u32(SEED_CELL)});
  float b2 = rfNoise(vec2(p.x * 0.94 - p.y * 0.34, p.x * 0.34 + p.y * 0.94), ${f(SHOWER_CORE_M)}, ${u32(SEED_CORE)});
  return smoothstep(0.2, 0.8, 0.48 * b0 + 0.36 * b1 + 0.16 * b2);
}

float showerThresholdForCover(float cover) {
  return 0.96 - 0.68 * pow(clamp(cover, 0.0, 1.0), 0.85);
}

// Parent-cloud coverage & congestus-top boost at horizontal xz so every precipitating shower patch sits squarely
// beneath a solid, thick, dark-based cloud (x = min cell strength 0..1, y = extra congestus height share 0..1).
vec2 precipCloudBoost(vec2 xz, float localCover) {
  if (uRainB.z < 0.5 || localCover <= 0.04) return vec2(0.0);
  vec2 q = xz + uRainA.xy;
  float pot = showerPotentialAt(q);
  float thr = showerThresholdForCover(localCover);
  float env = smoothstep(thr - 0.16, thr + 0.02, pot);
  float core = smoothstep(thr - 0.04, min(0.98, thr + 0.18), pot);
  return vec2(env, core);
}

// Extinction sigma (1/m), snow share 0..1, and approximate overhead cloud optical depth overheadTau at 3D point p
// for the sub-cloud volumetric rain/snow curtain march.
vec3 precipCurtainAt(vec3 p, float baseDeck) {
  float localCover = uLayer.w;
  float localBase = uLayer.x;
  float localTop = uLayer.x + uTopFrac / max(uLayer.z, 1e-6);
  float frontPot = 0.0, frontVirga = 0.0;
  if (uFrontA.w > 0.5) {
    FrontCloud fc = evalFrontCloud(p.xz, baseDeck);
    float below0 = max(0.0, fc.baseM - p.y);
    if (below0 > 1.0) fc = evalFrontCloud(p.xz - uRainA.zw * below0, baseDeck);
    localCover = fc.cover;
    localBase = fc.baseM;
    localTop = fc.topM;
    frontPot = fc.precipMmH;
    frontVirga = fc.virga;
  }
  if (localCover <= 0.04) return vec3(0.0);
  float depth = max(100.0, localTop - localBase);
  float vertTop = 1.0 - smoothstep(localBase + 0.15 * depth, localBase + 0.45 * depth, p.y);
  if (vertTop <= 0.0) return vec3(0.0);

  float below = max(0.0, localBase - p.y);
  vec2 q = (p.xz - uRainA.zw * below) + uRainA.xy;
  float cn = 0.65 * rfNoise(q, ${f(CURTAIN_COARSE_M)}, ${u32(SEED_CURT_A)})
           + 0.35 * rfNoise(q, ${f(CURTAIN_FINE_M)}, ${u32(SEED_CURT_B)});
  float virgaVert = smoothstep(localBase - ${f(SHOWER_VIRGA_M)} * (0.45 + 0.8 * cn), localBase, p.y);

  float showerRate = 0.0;
  if (uRainB.x > 0.0) {
    if (uRainB.z > 0.5) {
      float pot = showerPotentialAt(q);
      float thr = showerThresholdForCover(localCover);
      float env = smoothstep(thr - 0.14, thr + 0.02, pot);
      if (env > 0.0) {
        float core = smoothstep(thr, min(0.98, thr + 0.22), pot + 0.05 * (2.0 * cn - 1.0));
        float rimVirga = max(0.0, env - core) * virgaVert * 0.35;
        float evap = 1.0 - 0.3 * (1.0 - core) * (1.0 - cn) * min(1.0, below / 1800.0);
        showerRate = uRainB.x * ((1.75 - 0.7 * smoothstep(0.6, 0.95, localCover)) * core * (0.72 + 0.56 * cn) + rimVirga) * evap * vertTop;
      }
    } else if (uFrontA.w > 0.5) {
      showerRate = uRainB.x * smoothstep(0.2, 0.65, localCover) * vertTop;
    }
  }

  float frontalRate = 0.0;
  if (uFrontA.w > 0.5 && (frontPot > 0.0 || frontVirga > 0.0)) {
    float pot = showerPotentialAt(q * 0.9 + vec2(1300.0, -700.0));
    float bandMod = (0.55 + 1.0 * pot) * (0.75 + 0.5 * cn);
    float coverGate = smoothstep(0.55, 0.85, localCover);
    frontalRate = (frontPot * bandMod + frontVirga * virgaVert * 1.4) * coverGate * vertTop;
  }

  float totalRate = clamp(showerRate + frontalRate, 0.0, 120.0);
  if (totalRate <= 0.02) return vec3(0.0);

  float snowShare = frontalRate >= showerRate && uFrontA.w > 0.5 ? uFrontC.w : step(0.8, uRainB.y);
  // Koschmieder optical extinction fit (weatherFields.ts: rain 0.25 R^0.63 /km, snow 1.3 R^0.8 /km), raised
  // for separate showers so that their shafts read clearly across 10-35 km valleys, not in a closed sheet of rain.
  float sheet = smoothstep(0.6, 0.95, localCover);
  float rainExt = mix(0.00032, 0.00025, sheet) * pow(totalRate, 0.63);
  float snowExt = mix(0.00135, 0.0013, sheet) * pow(totalRate, 0.80);
  float sigma = mix(rainExt, snowExt, snowShare) * uRainB.w;
  float colTau = clamp(depth * 0.012 * (0.6 + 0.6 * clamp(totalRate / 12.0, 0.0, 1.0)), 1.5, 18.0);
  return vec3(sigma, snowShare, colTau);
}
`;
