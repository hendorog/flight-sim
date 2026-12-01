// Synoptic weather fronts (cold fronts and warm fronts): shared pure-TypeScript evaluation for physics, sky and
// hydrology, plus its exact GLSL twin (WEATHER_FRONT_GLSL) for the volumetric cloud ray-march, mid/cirrus sheets,
// ground cloud-shadow pass and 3D frontal rain/snow curtains. Node-safe, zero allocations on the hot path.
//
// Coordinate convention (both TypeScript and GLSL evaluate in three.js horizontal `(x = east, z = -north)`):
//   The front advances FROM `fromDeg` true toward `fromDeg + 180`:
//     ux = -sin(fromDeg), uz = cos(fromDeg)
//     posM(t) = offsetM + speed * t
//     along = x * ux + z * uz          (signed projection along the front's motion)
//     cross = -x * uz + z * ux         (coordinate along the frontal line)
//     wave(cross) = 2400 * sin(cross / 19000 + 1.1) + 1100 * sin(cross / 7300 - 0.7)
//     s = (along - posM(t)) + wave(cross)
//   Thus:
//     s > 0  lies AHEAD of the advancing front (pre-frontal sector),
//     s = 0  lies ON the undulating surface frontal boundary,
//     s < 0  lies BEHIND the front (post-frontal sector).
//
// Synoptic cross-sections:
//   Cold front (`mode = 1`):
//     - Pre-frontal warm sector (`s > +9 km`): ambient cover/base/top, streaming anvil/cirrus plume out to +38 km.
//     - Frontal convergence wall & shelf/arcus (`s in [-9 km, +8.5 km]`): steep leading cloud wall (`cloudCover -> 1`),
//       dark lowered ragged base (`~300..700 m`), surging congestus/CB tops (`up to ~6.5 km`), narrow heavy frontal
//       rainband (`s in [-6 km, +3.2 km]`, up to `9..28 mm/h` in cellular squall cores), frontal updraft + wind veer
//       + gust surge + barometric trough.
//     - Post-frontal cold sector (`s < -9.5 km`): sharp clearing slot right behind the wall (`cover ~ 0.12`), settling
//       into crisp high-visibility (`65 km`) cool air (`-9 K * strength`) with scattered fair-weather cumulus (`0.26`).
//   Warm front (`mode = 2`):
//     - Far ahead (`s = +68..+24 km`): thickening high cirrus shield (`cirrusCover -> 0.95`) over downward-sloping
//       altostratus wedge (`midAltM` sloping from `6200 m` at `+44 km` down to `2900 m` at `+10 km`).
//     - Main frontal nimbostratus shield (`s in [-4 km, +24 km]`): overcast (`cover -> 1`), base sloping steadily down
//       from `1750 m` ahead to `~340 m` at the surface front, ragged scud, leading virga (`+18..+24 km`) and steady
//       broad frontal rain/snow (`s in [-3.5 km, +18.5 km]`, `3..10 mm/h`), wind veering into the warm sector.
//     - Warm sector (`s < -5 km`): milder air (`+7 K * strength`), broken warm-sector stratocumulus (`cover ~ 0.52`),
//       moderate haze (`visibility ~ 20 km`).

import { DEG, KT, clamp, smoothstep } from '../../core/math';
import type { PrecipType, WeatherFront, WeatherSettings } from '../../core/types';
import { CLOUD_TYPE_PROFILES, cloudTypeOf, frontOf, frontPositionAt, midLayerOf, type MidLayer } from '../../core/weatherFields';
import { AIRPORT } from '../../core/world';

/** Synoptic along-front wave amplitudes and wavelengths, m (shared with GLSL). */
export const FRONT_WAVE_AMP1_M = 2400;
export const FRONT_WAVE_LEN1_M = 19_000;
export const FRONT_WAVE_AMP2_M = 1100;
export const FRONT_WAVE_LEN2_M = 7_300;

export interface FrontSample {
  /** Signed distance ahead of the surface front, m (+ ahead, 0 at front, - behind). */
  sM: number;
  /** Local low-layer cloud cover, 0..1. */
  cover: number;
  /** Local nominal cloud base and top, m MSL. */
  baseM: number;
  topM: number;
  /** Local cloud character terms: deckness 0..1, base raggedness 0..1, congestus type bias 0..1, extinction scale. */
  deck: number;
  ragged: number;
  typeBias: number;
  extinctionScale: number;
  /** Local mid-level altostratus/altocumulus sheet cover (0..1) and altitude (m MSL). */
  midCover: number;
  midAltM: number;
  /** Local high cirrus cover, 0..1. */
  cirrusCover: number;
  /** Frontal band precipitation potential (before fine curtain texture), mm/h, and snow share 0..1. */
  precipPotentialMmH: number;
  precipVirga: number;
  precipType: PrecipType;
  /** Cross-frontal 10 m wind perturbation (NED m/s), extra gust amplitude (kt), frontal updraft (m/s) and shear turbulence (0..1). */
  windDeltaN: number;
  windDeltaE: number;
  gustAddKt: number;
  updraftMs: number;
  turbulence: number;
  /** Cross-frontal air-mass temperature delta (K), sea-level pressure trough delta (hPa), and prevailing clear-air visibility (m). */
  tempDeltaK: number;
  qnhDeltaHpa: number;
  visibilityM: number;
}

export const emptyFrontSample = (): FrontSample => ({
  sM: 0,
  cover: 0,
  baseM: 1500,
  topM: 2600,
  deck: 0,
  ragged: 0,
  typeBias: 0,
  extinctionScale: 1,
  midCover: 0,
  midAltM: 4500,
  cirrusCover: 0.1,
  precipPotentialMmH: 0,
  precipVirga: 0,
  precipType: 'none',
  windDeltaN: 0,
  windDeltaE: 0,
  gustAddKt: 0,
  updraftMs: 0,
  turbulence: 0,
  tempDeltaK: 0,
  qnhDeltaHpa: 0,
  visibilityM: 60_000,
});

const _mid: MidLayer = { cover: 0, type: 'altostratus', altM: 4500 };

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Signed distance ahead of `front` at three.js `(x = east, z = -north)` and simulation time `t` (s). */
export function frontSignedDistanceM(front: WeatherFront, t: number, x: number, z: number): number {
  const a = front.fromDeg * DEG;
  const ux = -Math.sin(a);
  const uz = Math.cos(a);
  const posM = frontPositionAt(front, t);
  const along = x * ux + z * uz;
  const cross = -x * uz + z * ux;
  const wave = FRONT_WAVE_AMP1_M * Math.sin(cross / FRONT_WAVE_LEN1_M + 1.1) + FRONT_WAVE_AMP2_M * Math.sin(cross / FRONT_WAVE_LEN2_M - 0.7);
  return along - posM + wave;
}

/** Surface air temperature (deg C) at field elevation with `isaDev` K, used to switch frontal rain to snow in winter. */
export function frontalSnowShare(isaDevK: number): number {
  const fieldC = 15 - 0.0065 * AIRPORT.elevation + isaDevK;
  return 1 - smoothstep(-0.5, 2.0, fieldC);
}

/**
 * Evaluate the full synoptic cross-section of `front` at NED `(north, east)` and simulation time `t` (s) into `out`.
 * Far ahead of the front (`s >> +65 km`), every cloud, wind and thermodynamic quantity relaxes smoothly to `w`.
 */
export function sampleFrontAt(front: WeatherFront, w: WeatherSettings, t: number, north: number, east: number, out: FrontSample): FrontSample {
  const x = east;
  const z = -north;
  const s = frontSignedDistanceM(front, t, x, z);
  const I = clamp(front.strength, 0.1, 1);

  const baseCover = clamp(w.cloudCover, 0, 1);
  const baseBaseM = Math.min(w.cloudBaseM, w.cloudTopM - 100);
  const baseTopM = Math.max(w.cloudTopM, baseBaseM + 100);
  const baseCirrus = typeof w.cirrusCover === 'number' && Number.isFinite(w.cirrusCover) ? clamp(w.cirrusCover, 0, 1) : 0.1;
  const mid = midLayerOf(w, _mid);
  const prof = CLOUD_TYPE_PROFILES[cloudTypeOf(w)];
  const baseDeck = mix(smoothstep(0.5, 0.9, baseCover), prof.deckOverride, prof.deckWeight);

  out.sM = s;

  const fromRad = w.windDirectionDeg * DEG;
  const u10 = Math.max(0, w.windSpeedKt) * KT;
  const baseToN = -Math.cos(fromRad);
  const baseToE = -Math.sin(fromRad);

  if (front.type === 'cold') {
    const a = front.fromDeg * DEG;
    const ux = -Math.sin(a);
    const uz = Math.cos(a);
    const crossA = -x * uz + z * ux;
    const towerWave = 0.80 + 0.20 * (0.6 * Math.sin(crossA / 2900 + 0.4) + 0.4 * Math.cos(crossA / 1250 - 1.2));

    // Steep advancing convective squall wall (+4.8 km -> +1.8 km) and crisp back-edge clearing (-3.8 km -> -7.4 km).
    const leadWall = smoothstep(4800, 1800, s);
    const backClear = smoothstep(-7400, -3800, s);
    const band = leadWall * backClear;
    // Low dark shelf / arcus cloud protruding ahead of the main rain wall (+0.8 km .. +7.6 km).
    const shelf = smoothstep(7600, 4400, s) * (1 - smoothstep(2600, 400, s));
    // Post-frontal cold air mass fraction (0 in warm sector ahead, 1 behind the cold front).
    const postCold = 1 - smoothstep(-8500, 3000, s);
    // Dry subsiding slot right behind the squall wall (-18 km .. -6.5 km) and pre-frontal inflow clearing (+6 km .. +17 km).
    const drySlot = smoothstep(-18_000, -12_000, s) * (1 - smoothstep(-8500, -5000, s));
    const inflowSlot = smoothstep(17_500, 12_000, s) * (1 - smoothstep(8000, 5200, s));

    const postCover = mix(0.24, 0.10, drySlot);
    const preCover = mix(baseCover, baseCover * 0.42, inflowSlot);
    const sectorCover = mix(preCover, postCover, postCold);
    const wallCover = smoothstep(0.04, 0.42, band);
    out.cover = clamp(mix(sectorCover, Math.min(1, 0.97 + 0.03 * I), Math.max(wallCover, 0.84 * shelf)), 0, 1);

    const wallBase = Math.max(260, Math.min(baseBaseM, 780 - 340 * I));
    const shelfBase = Math.max(240, wallBase - 90 * I);
    const postBase = Math.max(baseBaseM, 1450);
    const sectorBase = mix(baseBaseM, postBase, postCold);
    out.baseM = mix(mix(sectorBase, wallBase, wallCover), shelfBase, 0.72 * shelf * (1 - wallCover));

    const wallTop = Math.max(baseTopM + 1400, out.baseM + (3700 + 3000 * I) * towerWave);
    const shelfTop = shelfBase + 1050 + 350 * I;
    const postTop = out.baseM + 950;
    const outerTop = mix(mix(baseTopM, postTop, postCold), shelfTop, 0.85 * shelf * (1 - wallCover));
    out.topM = Math.max(out.baseM + 250, mix(outerTop, wallTop, smoothstep(0.16, 0.72, band)));

    out.deck = mix(mix(baseDeck, 0, postCold), 0.35, Math.max(wallCover * 0.6, shelf * 0.8));
    out.ragged = clamp(0.9 * wallCover + 0.6 * shelf, 0, 1);
    out.typeBias = clamp(0.85 * wallCover + 0.25 * postCold * (1 - wallCover), 0, 1);
    out.extinctionScale = mix(1.0, 1.45 + 0.45 * I, Math.max(wallCover, 0.7 * shelf));

    // Pre-frontal altocumulus/altostratus shelf & streaming anvil cirrus ahead of the cold-front towers.
    const anvilPlume = smoothstep(42_000, 14_000, s) * smoothstep(-9000, -2500, s);
    out.cirrusCover = clamp(mix(mix(baseCirrus, 0.03, postCold), Math.min(1, 0.55 + 0.40 * I), anvilPlume), 0, 1);
    const midBand = smoothstep(22_000, 6000, s) * smoothstep(-6500, -1500, s);
    out.midCover = clamp(Math.max(mid.cover * (1 - postCold), 0.68 * I * midBand), 0, 1);
    out.midAltM = Math.max(out.topM + 500, mix(5200, 4100, smoothstep(22_000, 2000, s)));

    // Heavy narrow cold-frontal rainband strictly inside the thick wall (`s in [-6.0 km, +3.4 km]`).
    const rainCore = smoothstep(3400, 900, s) * smoothstep(-6200, -2400, s);
    out.precipPotentialMmH = rainCore * (7 + 20 * I);
    out.precipVirga = shelf * (1 - rainCore) * 0.6;

    // Cross-frontal wind veer (+52 deg * I behind front), post-frontal speed boost, gust front & frontal updraft.
    const veerRad = 52 * DEG * I * postCold;
    const postSpeed = Math.max(u10, 6 * KT) + (4 + 8 * I) * KT * postCold;
    const newFrom = fromRad + veerRad;
    const targetToN = -Math.cos(newFrom) * postSpeed;
    const targetToE = -Math.sin(newFrom) * postSpeed;
    // Also add low-level convergence into the front line inside `band + shelf`.
    const fAng = front.fromDeg * DEG;
    const frontMoveN = -Math.cos(fAng);
    const frontMoveE = -Math.sin(fAng);
    const squallPush = (2.5 + 4.5 * I) * KT * Math.max(band, shelf);
    out.windDeltaN = (targetToN - baseToN * u10) * postCold + frontMoveN * squallPush;
    out.windDeltaE = (targetToE - baseToE * u10) * postCold + frontMoveE * squallPush;
    out.gustAddKt = (6 + 11 * I) * Math.max(band, 0.8 * shelf) + 3 * I * postCold;
    out.updraftMs = (1.4 + 2.8 * I) * smoothstep(6500, 2000, s) * smoothstep(-3500, 500, s);
    out.turbulence = clamp((0.30 + 0.48 * I) * Math.max(band, 0.75 * shelf) + 0.16 * I * postCold, 0, 1);

    out.tempDeltaK = -(3.5 + 6.5 * I) * postCold;
    const trough = Math.exp(-((s / 9500) ** 2));
    out.qnhDeltaHpa = -(1.8 + 3.2 * I) * trough + 2.2 * I * smoothstep(-6000, -28_000, s);
    out.visibilityM = mix(w.visibilityM, Math.max(w.visibilityM, 65_000), postCold * (1 - band));

    const snow = frontalSnowShare(w.isaDeviation + out.tempDeltaK);
    out.precipType =
      out.precipPotentialMmH > 0.01 || out.precipVirga > 0.01
        ? snow > 0.5
          ? 'snow'
          : out.precipPotentialMmH > 0.25
            ? 'rain'
            : 'drizzle'
        : 'none';
  } else {
    // Warm front: wide sloping overrunning shield spanning s = +68 km down to -6 km, warm sector behind (s < -6 km).
    const cirrusRamp = smoothstep(70_000, 24_000, s) * smoothstep(-18_000, -4000, s);
    const midRamp = smoothstep(46_000, 16_000, s) * smoothstep(-12_000, -3000, s);
    const nimboLead = smoothstep(26_000, 10_000, s);
    const nimboBack = smoothstep(-11_000, -3000, s);
    const shield = nimboLead * nimboBack;
    const warmSector = 1 - smoothstep(-12_000, 2000, s);

    const warmCover = 0.48 + 0.12 * I;
    out.cover = clamp(mix(mix(baseCover, warmCover, warmSector), 1.0, shield), 0, 1);

    // Base slopes gently down toward the surface warm front: 1850 m at +25 km -> ~320..480 m near s = 0, lifting to 950 m in warm sector.
    const frontLowBase = Math.max(240, 500 - 180 * I);
    const slopingBase = mix(Math.max(baseBaseM, 1850), frontLowBase, smoothstep(25_000, 1500, s));
    const warmBase = 950;
    out.baseM = mix(mix(baseBaseM, warmBase, warmSector), slopingBase, shield);

    const shieldTop = Math.max(baseTopM, out.baseM + 2600 + 1300 * I);
    const warmTop = warmBase + 1150;
    out.topM = Math.max(out.baseM + 250, mix(mix(baseTopM, warmTop, warmSector), shieldTop, shield));

    out.deck = mix(mix(baseDeck, 0.65, warmSector), 1.0, shield);
    out.ragged = clamp(0.85 * shield, 0, 1);
    out.typeBias = 0;
    out.extinctionScale = mix(1.0, 1.65 + 0.35 * I, shield);

    out.cirrusCover = clamp(mix(mix(baseCirrus, 0.25, warmSector), Math.min(1, 0.65 + 0.32 * I), cirrusRamp), 0, 1);
    // Sloping altostratus wedge: 6200 m at +45 km descending to 3100 m as it merges with the nimbostratus!
    out.midCover = clamp(Math.max(mid.cover * (1 - warmSector), (0.65 + 0.32 * I) * midRamp), 0, 1);
    out.midAltM = mix(6200, 3100, smoothstep(46_000, 8000, s));

    // Steady wide warm-frontal rain ahead of the surface front (-3.5 km .. +19 km), with leading virga (+18..+25 km).
    const steadyRain = smoothstep(20_000, 9000, s) * smoothstep(-6500, -1500, s);
    const virgaShelf = smoothstep(26_000, 19_000, s) * (1 - steadyRain);
    out.precipPotentialMmH = steadyRain * (2.5 + 7.5 * I) + 0.4 * I * warmSector * (1 - steadyRain) * smoothstep(-4000, -10_000, s);
    out.precipVirga = virgaShelf * 0.85;

    // Warm-frontal wind veer (+38 deg * I into warm sector) and gentle overrunning lift.
    const veerRad = 38 * DEG * I * warmSector;
    const warmSpeed = Math.max(u10, 5 * KT) + (2 + 4 * I) * KT * shield;
    const newFrom = fromRad + veerRad;
    const targetToN = -Math.cos(newFrom) * warmSpeed;
    const targetToE = -Math.sin(newFrom) * warmSpeed;
    const blendW = Math.max(warmSector, 0.55 * shield);
    out.windDeltaN = (targetToN - baseToN * u10) * blendW;
    out.windDeltaE = (targetToE - baseToE * u10) * blendW;
    out.gustAddKt = (2 + 4 * I) * shield;
    out.updraftMs = (0.35 + 0.55 * I) * shield;
    out.turbulence = clamp((0.15 + 0.22 * I) * shield, 0, 1);

    out.tempDeltaK = +(3.0 + 5.5 * I) * warmSector;
    const trough = Math.exp(-((s / 16_000) ** 2));
    out.qnhDeltaHpa = -(2.0 + 3.0 * I) * trough - 1.0 * I * warmSector;
    out.visibilityM = mix(w.visibilityM, Math.min(w.visibilityM, 20_000), Math.max(warmSector, 0.7 * shield));

    const snow = frontalSnowShare(w.isaDeviation + out.tempDeltaK);
    out.precipType =
      out.precipPotentialMmH > 0.01 || out.precipVirga > 0.01 ? (snow > 0.5 ? 'snow' : steadyRain > 0.15 ? 'rain' : 'drizzle') : 'none';
  }

  return out;
}

/**
 * Outer vertical bounding shell `[minBaseM, maxExtendedTopM]` of the low cloud layer across the whole frontal domain,
 * so `CloudModel` (`uLayer.x`, `uLayer.y`) encloses both the lowered frontal scud base and the towering frontal wall.
 */
export function frontLayerBounds(front: WeatherFront, w: WeatherSettings, baseTowerExt: number, out: { baseM: number; topM: number }): { baseM: number; topM: number } {
  const I = clamp(front.strength, 0.1, 1);
  const b0 = Math.min(w.cloudBaseM, w.cloudTopM - 100);
  const t0 = Math.max(w.cloudTopM, b0 + 100);
  const plainTop = b0 + (t0 - b0) * baseTowerExt;
  if (front.type === 'cold') {
    const wallBase = Math.max(240, Math.min(b0, 780 - 340 * I) - 90 * I);
    const wallNominalTop = Math.max(t0 + 1400, wallBase + 3700 + 3000 * I);
    // Cold-front congestus towers extend by up to 1.25x above nominal wall top.
    out.baseM = Math.min(b0, wallBase);
    out.topM = Math.max(plainTop, wallBase + (wallNominalTop - wallBase) * 1.25);
  } else {
    const lowBase = Math.max(240, Math.min(b0, 500 - 180 * I));
    const shieldTop = Math.max(t0, lowBase + 2600 + 1300 * I) * 1.1;
    out.baseM = Math.min(b0, lowBase);
    out.topM = Math.max(plainTop, shieldTop);
  }
  return out;
}

/** Fill the three `vec4` uniforms (`uFrontA`, `uFrontB`, `uFrontC`) for `WEATHER_FRONT_GLSL`; `uFrontA.w = 0` when absent. */
export function writeFrontUniforms(
  w: WeatherSettings,
  simTime: number,
  uFrontA: { set(x: number, y: number, z: number, w: number): unknown },
  uFrontB: { set(x: number, y: number, z: number, w: number): unknown },
  uFrontC: { set(x: number, y: number, z: number, w: number): unknown },
): boolean {
  const front = frontOf(w);
  if (!front) {
    uFrontA.set(0, 1, 0, 0);
    uFrontB.set(0, 0, 1500, 2600);
    uFrontC.set(0.1, 0, 4500, 0);
    return false;
  }
  const a = front.fromDeg * DEG;
  const ux = -Math.sin(a);
  const uz = Math.cos(a);
  const posM = frontPositionAt(front, simTime);
  const mode = front.type === 'cold' ? 1 : 2;
  uFrontA.set(ux, uz, posM, mode);

  const baseM = Math.min(w.cloudBaseM, w.cloudTopM - 100);
  const topM = Math.max(w.cloudTopM, baseM + 100);
  uFrontB.set(front.strength, clamp(w.cloudCover, 0, 1), baseM, topM);

  const cirrus = typeof w.cirrusCover === 'number' && Number.isFinite(w.cirrusCover) ? clamp(w.cirrusCover, 0, 1) : 0.1;
  const mid = midLayerOf(w, _mid);
  // Representative frontal snow share (evaluated in the precipitating frontal zone).
  const snow = frontalSnowShare(w.isaDeviation + (front.type === 'cold' ? -2.0 * front.strength : 0));
  uFrontC.set(cirrus, mid.cover, mid.altM, snow);
  return true;
}

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));

/**
 * GLSL twin of `frontSignedDistanceM` and `sampleFrontAt` for `CLOUD_MODEL_GLSL` and `MARCH_FRAG`.
 * Uniforms:
 *   uFrontA: xy = unit propagation vector (east, south), z = posM(t), w = mode (0 off, 1 cold, 2 warm)
 *   uFrontB: x = strength, y = baseCover, z = baseBaseM, w = baseTopM
 *   uFrontC: x = baseCirrus, y = baseMidCover, z = baseMidAltM, w = frontSnowShare
 */
export const WEATHER_FRONT_GLSL = /* glsl */ `
uniform vec4 uFrontA;
uniform vec4 uFrontB;
uniform vec4 uFrontC;

float frontSignedDist(vec2 xz) {
  float along = xz.x * uFrontA.x + xz.y * uFrontA.y;
  float crossA = -xz.x * uFrontA.y + xz.y * uFrontA.x;
  float wave = ${f(FRONT_WAVE_AMP1_M)} * sin(crossA / ${f(FRONT_WAVE_LEN1_M)} + 1.1)
             + ${f(FRONT_WAVE_AMP2_M)} * sin(crossA / ${f(FRONT_WAVE_LEN2_M)} - 0.7);
  return along - uFrontA.z + wave;
}

struct FrontCloud {
  float s;
  float cover;
  float baseM;
  float topM;
  float deck;
  float wall;
  float ragged;
  float typeBias;
  float extScale;
  float precipMmH;
  float virga;
};

FrontCloud evalFrontCloud(vec2 xz, float baseDeck) {
  FrontCloud fc;
  float s = frontSignedDist(xz);
  fc.s = s;
  float I = uFrontB.x;
  float bCover = uFrontB.y, bBase = uFrontB.z, bTop = uFrontB.w;
  if (uFrontA.w < 1.5) {
    // Cold front
    float crossA = -xz.x * uFrontA.y + xz.y * uFrontA.x;
    float towerWave = 0.80 + 0.20 * (0.6 * sin(crossA / 2900.0 + 0.4) + 0.4 * cos(crossA / 1250.0 - 1.2));
    float leadW = smoothstep(4800.0, 1800.0, s);
    float backC = smoothstep(-7400.0, -3800.0, s);
    float band = leadW * backC;
    float shelf = smoothstep(7600.0, 4400.0, s) * (1.0 - smoothstep(2600.0, 400.0, s));
    float postCold = 1.0 - smoothstep(-8500.0, 3000.0, s);
    float drySlot = smoothstep(-18000.0, -12000.0, s) * (1.0 - smoothstep(-8500.0, -5000.0, s));
    float inflowSlot = smoothstep(17500.0, 12000.0, s) * (1.0 - smoothstep(8000.0, 5200.0, s));
    float sectorCover = mix(mix(bCover, bCover * 0.42, inflowSlot), mix(0.24, 0.10, drySlot), postCold);
    float wallCover = smoothstep(0.04, 0.42, band);
    fc.cover = clamp(mix(sectorCover, min(1.0, 0.97 + 0.03 * I), max(wallCover, 0.84 * shelf)), 0.0, 1.0);
    float wallBase = max(260.0, min(bBase, 780.0 - 340.0 * I));
    float shelfBase = max(240.0, wallBase - 90.0 * I);
    float sectorBase = mix(bBase, max(bBase, 1450.0), postCold);
    fc.baseM = mix(mix(sectorBase, wallBase, wallCover), shelfBase, 0.72 * shelf * (1.0 - wallCover));
    float wallTop = max(bTop + 1400.0, fc.baseM + (3700.0 + 3000.0 * I) * towerWave);
    float shelfTop = shelfBase + 1050.0 + 350.0 * I;
    float postTop = fc.baseM + 950.0;
    float outerTop = mix(mix(bTop, postTop, postCold), shelfTop, 0.85 * shelf * (1.0 - wallCover));
    fc.topM = max(fc.baseM + 250.0, mix(outerTop, wallTop, smoothstep(0.16, 0.72, band)));
    fc.deck = mix(mix(baseDeck, 0.0, postCold), 0.16, max(wallCover, shelf * 0.8));
    fc.wall = clamp(max(wallCover, 0.82 * shelf), 0.0, 1.0);
    fc.ragged = clamp(0.9 * wallCover + 0.6 * shelf, 0.0, 1.0);
    fc.typeBias = clamp(0.85 * wallCover + 0.25 * postCold * (1.0 - wallCover), 0.0, 1.0);
    fc.extScale = mix(1.0, 1.45 + 0.45 * I, max(wallCover, 0.7 * shelf));
    float rainCore = smoothstep(3400.0, 900.0, s) * smoothstep(-6200.0, -2400.0, s);
    fc.precipMmH = rainCore * (7.0 + 20.0 * I);
    fc.virga = shelf * (1.0 - rainCore) * 0.6;
  } else {
    // Warm front
    float shield = smoothstep(26000.0, 10000.0, s) * smoothstep(-11000.0, -3000.0, s);
    float warmSec = 1.0 - smoothstep(-12000.0, 2000.0, s);
    fc.cover = clamp(mix(mix(bCover, 0.48 + 0.12 * I, warmSec), 1.0, shield), 0.0, 1.0);
    float frontLowBase = max(240.0, 500.0 - 180.0 * I);
    float slopingBase = mix(max(bBase, 1850.0), frontLowBase, smoothstep(25000.0, 1500.0, s));
    fc.baseM = mix(mix(bBase, 950.0, warmSec), slopingBase, shield);
    float shieldTop = max(bTop, fc.baseM + 2600.0 + 1300.0 * I);
    fc.topM = max(fc.baseM + 250.0, mix(mix(bTop, 2100.0, warmSec), shieldTop, shield));
    fc.deck = mix(mix(baseDeck, 0.65, warmSec), 1.0, shield);
    fc.wall = clamp(shield, 0.0, 1.0);
    fc.ragged = clamp(0.85 * shield, 0.0, 1.0);
    fc.typeBias = 0.0;
    fc.extScale = mix(1.0, 1.65 + 0.35 * I, shield);
    float steadyRain = smoothstep(20000.0, 9000.0, s) * smoothstep(-6500.0, -1500.0, s);
    float virgaShelf = smoothstep(26000.0, 19000.0, s) * (1.0 - steadyRain);
    fc.precipMmH = steadyRain * (2.5 + 7.5 * I) + 0.4 * I * warmSec * (1.0 - steadyRain) * smoothstep(-4000.0, -10000.0, s);
    fc.virga = virgaShelf * 0.85;
  }
  return fc;
}

// Local mid-level sheet (cover, altitude m MSL) across the front.
vec2 evalFrontMid(vec2 xz) {
  float s = frontSignedDist(xz);
  float I = uFrontB.x;
  if (uFrontA.w < 1.5) {
    float postCold = 1.0 - smoothstep(-9500.0, 3500.0, s);
    float midBand = smoothstep(22000.0, 6000.0, s) * smoothstep(-7500.0, -1500.0, s);
    float cov = clamp(max(uFrontC.y * (1.0 - postCold), 0.68 * I * midBand), 0.0, 1.0);
    float alt = mix(5200.0, 4100.0, smoothstep(22000.0, 2000.0, s));
    return vec2(cov, alt);
  }
  float warmSec = 1.0 - smoothstep(-12000.0, 2000.0, s);
  float midRamp = smoothstep(46000.0, 16000.0, s) * smoothstep(-12000.0, -3000.0, s);
  float cov = clamp(max(uFrontC.y * (1.0 - warmSec), (0.65 + 0.32 * I) * midRamp), 0.0, 1.0);
  float alt = mix(6200.0, 3100.0, smoothstep(46000.0, 8000.0, s));
  return vec2(cov, alt);
}

// Local high cirrus cover 0..1 across the front.
float evalFrontCirrus(vec2 xz) {
  float s = frontSignedDist(xz);
  float I = uFrontB.x;
  if (uFrontA.w < 1.5) {
    float postCold = 1.0 - smoothstep(-9500.0, 3500.0, s);
    float plume = smoothstep(42000.0, 14000.0, s) * smoothstep(-10000.0, -2500.0, s);
    return clamp(mix(mix(uFrontC.x, 0.03, postCold), min(1.0, 0.55 + 0.40 * I), plume), 0.0, 1.0);
  }
  float warmSec = 1.0 - smoothstep(-12000.0, 2000.0, s);
  float ramp = smoothstep(70000.0, 24000.0, s) * smoothstep(-18000.0, -4000.0, s);
  return clamp(mix(mix(uFrontC.x, 0.25, warmSec), min(1.0, 0.65 + 0.32 * I), ramp), 0.0, 1.0);
}
`;
