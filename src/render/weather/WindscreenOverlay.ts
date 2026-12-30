// Rain, snow, hail and cracks on the windscreen and canopy glass in the cockpit view: a post-TAA overlay
// (PostPipeline.addOverlay) that copies its input, then draws the aircraft's glazing meshes (the meshes named
// 'glazing' under ctx.aircraftRoot, render/aircraft/fuselage.ts: every fixed-wing type and every helicopter) a second
// time with a shader of its own. That shader keeps the glazing's window coverage (its alpha map, so only the windows
// draw), tests itself against the scene depth (the cabin, the panel and the airframe in front of the glass hide it),
// and draws on the glass at the glass's own position in the aircraft frame, so the drops stay on the glass when the
// head moves. Not drawn in any other camera mode.
//
// The state it draws (windscreenWater.ts: wetness, snow, the hail strike rate, the airflow share and the moving
// drops' phase) follows the precipitation at the aircraft (ctx.weatherFx.precip; at the camera on pages without it)
// and the air speed over the glass (the true airspeed, or a nose propeller's slipstream). Layers, each on a hashed grid on the glass (pcg4d, Jarzynski and Olano 2020), at most one
// cell read per layer:
//   fine drops the look of a wet windscreen (owner's video of a C172 landing in rain, 2026-12-30): drops about 1 mm
//              across by the hundred, four layers in the airflow chart, two that sit and creep and two that slide
//              with the phase (from an idling engine's slipstream on, faster with more air: grainSpeedMs). Each shows a wide view of the scene above it (0.7 of them) or below, so they are bright
//              grains over trees and ground and hardly show against the sky; patchy; cover keeps a drop's area below a
//              pixel, so the grain does not shimmer
//   mist       the finest spray: a pale mottled veil fixed on the glass (MIST_VEIL), by the rain and not by the air
//   tracks     drops that land, run a short way up the glass, faster with more air, and stop; each wipes the mist from
//              its path, which stays where it is and mists over again (owner's close-up of the landing video)
//   beads      two grids (3.6 and 7.5 mm) in the gravity chart: drops that sit and grow, each living DROP_LIFE_S then
//              replaced; they give way in the least slipstream to the sliding fine drops and a few beads driven with
//              them; sitting beads stay in the aerodynamic shadow (the
//              window ending within SHADOW_SILL_M below the pixel or SHADOW_POST_M to either side)
//   runners    parked, no slipstream: a heavy drop (RUNNER_R_M) per cell of RUNNER_COL_M x RUNNER_CELL_M of the gravity
//              chart, sliding by the phase in stick-slip down a wandering path fixed on the glass, a rill behind it;
//              it takes up the beads in its way, and the cleared path beads over again along the cell
//   impacts    three sizes of cell in the airflow chart, one drop per cell and cycle: it lands with an opening crown
//              (0.07 s) and, as the airflow share rises, is driven up the glass faster and faster into a thinning tail
//   rivulets   at speed, a few: two layers of columns (STREAM_COL_M and 1.7 times it) in the airflow chart, water threads
//              0.12 to 0.42 m long and about STREAM_WIDTH_M wide on wandering paths fixed on the glass, scrolled by
//              the phase; drawn as cylinder lenses (dark along one edge, lit along the other)
//   sheet      at speed: two octaves of value noise running with the phase, whose slope bends the view by up to
//              SHEET_BEND_M and shades it, and a smear of the view along the flow over SMEAR_M; both slight, so the
//              view stays steady (owner's review)
//   Impacts, runners, rivulets and the sheet grow with the rain intensity (uRain), not only the wetness, which is
//   nearly full in light rain. A site fades in and out as the density passes its hash (present()), never at once.
//   Charts: the gravity chart follows fall lines away from a vertical axis through the canopy, the airflow chart
//   streamlines away from a fore-and-aft axis AXIS_BELOW_M under the glazing's centre (up and outward on a windscreen,
//   aft along the side windows). Both are single-valued over the canopy and use the smooth surface normal: frames
//   taken per pixel broke the pattern at the mesh's edges or swirled it.
//   No water, snow or hail is drawn where the airframe stands within BACKING_M behind the glass (the roof edge).
//   snow       7 mm cells in the glass frame: white flakes living SNOW_LIFE_S that turn to water drops as they melt
//   slush      white along the sill: where the window ends (its coverage in the alpha map ends, or the scene depth
//              shows the coaming, a post or the cabin in front of the glass) within 15 to 35 mm (hashed per 12 mm)
//              times the slush level below the pixel, found through the screen derivatives of the glass position and
//              the texture coordinates
//   hail       40 mm cells along the drops' motion, (1 + 3 airShare) times longer along it: one strike per cell and
//              cycle of HAIL_WET_S (0.35 of it at speed) at the strike rate of the pixel (the fall part weighted by
//              how far the glass faces up, the airspeed part by how far it faces the airflow): a white star-shaped
//              splash for HAIL_SPLASH_S, stretched downstream by the same factor, then a wet spot (a drop) fading
//              out over the cycle
//   cracks     the windscreen cracks of the hail damage (ctx.weatherFx.damage), placed where the crack's direction
//              from the pilot's eye meets the glass (a ray cast once per crack), in cast acrylic: 4 to 8 radial
//              cracks of unequal lengths, a crushed centre of CRACK_CORE_M (3 to 6 mm) and a stress-whitened zone a
//              few mm across; a crack larger than RUNNER_SIZE also sends 1 to 3 runners (wandering 1 px lines of 0.3
//              to 0.8 m, which reach the frame where it is near) and one larger than HOLE_SIZE is a ragged hole
//              (the scene behind it read without drops or film) with a white chipped rim and 4 short rays. Above
//              SHATTER_LEVEL every crack is drawn larger, so more of them have runners and holes. Laminated glass
//              (GlazingDef.laminated, the PC-12 only) also gets two broken arcs between the radial cracks
// A drop refracts the scene: it shows the view from its centre outward by DROP_REFRACT times the pixel's offset,
// so the outside appears inverted and smaller in each drop, darker at its rim (DROP_RIM) with a highlight of the
// sky toward the top of the glass; over the sky its centre is darkened by up to DROP_SKY_DARK. Snow, splashes and cracks are lit by the sky ambient and the direct sun
// (Atmosphere.cloudSky.directGround), as the precipitation streaks are.
// Cost per frame while active, measured 2026-12-30 at 1920x1080 in the C172 in moderate and heavy rain: 0.7 ms (0.4 ms
// before the impacts, rivulets and sheet): one full-screen copy and one draw of the glazing meshes (the window pixels
// only). Per window pixel: 2 depth and alpha-map reads, a hash or two per layer (8 for the sheet), up to 10 scene and
// depth reads for the smear and 5 per drop, 2 hashes (snow,
// hail) and up to 12 crack loops of 1 hash (and up to 3 runners each). With no
// precipitation on the glass and no cracks, or outside the cockpit view, active() is false and PostPipeline skips it:
// the frame is the same as without the overlay.
// Every constant is unconfirmed: look values set by eye.

import * as THREE from 'three';
import type { SceneEffect, SimContext } from '../../core/context';
import { DEPTH_GLSL } from '../../core/shaderLib';
import { emptyLocalPrecip, localPrecipAt, type LocalPrecip } from '../../physics/weather/stormPrecip';
import { MAX_CRACKS, SHATTER_LEVEL, type HailDamageState } from '../../sim/weather/hailDamage';
import { Atmosphere } from '../sky/Atmosphere';
import { FullscreenPass, passMaterial } from '../post/FullscreenPass';
import { cameraStormsAt, cameraStormsOf } from './stormSelection';
import { stormOverheadTau } from './stormShade';
import { GRAIN_WRAP_M, HAIL_SPLASH_S, HAIL_WET_S, RUN_WRAP_M, WindscreenWater, propWashMs, type GlassWeather } from './windscreenWater';
import type { WeatherEffectContext } from './index';

/** Life of a sitting drop before its site is drawn again, s. */
export const DROP_LIFE_S = 22;
/** Life of a flake on the glass, s (the last 40 % of it melting to water). */
export const SNOW_LIFE_S = 6;
/** How far beyond its centre a drop shows the scene, in multiples of the pixel's offset from the centre. */
export const DROP_REFRACT = 7;
/** Darkening at a drop's rim, share. */
export const DROP_RIM = 0.35;
/** Darkening at the centre of a drop seen against the sky, share. */
export const DROP_SKY_DARK = 0.15;
/** A hail splash's radiance over that of the scene behind the glass, at least the sky-lit white. Unconfirmed. */
export const SPLASH_OVER_SCENE = 2;
/** Crack size (HailDamageState cracks[].size, 0..1) above which a crack sends runners, and above which it is a hole. */
export const RUNNER_SIZE = 0.6;
export const HOLE_SIZE = 0.85;
/** Radius of a crack's crushed centre at size 0 and 1, m. */
export const CRACK_CORE_M: readonly [number, number] = [0.003, 0.006];
/** Rivulet columns across the motion, m; the width of a rivulet, m. */
export const STREAM_COL_M = 0.022;
export const STREAM_WIDTH_M = 0.0018;
/** How far a rivulet's edge displaces the view behind it, m on the glass. */
export const RILL_BEND_M = 0.007;
/** Runner cells: across and along the glass, m (RUN_WRAP_M is a whole number of them), and a runner's radius, m. */
export const RUNNER_COL_M = 0.026;
export const RUNNER_CELL_M = RUN_WRAP_M / 16;
export const RUNNER_R_M = 0.0022;
/** Greatest displacement of the view by the water sheet in the heaviest rain at speed, m on the glass. */
export const SHEET_BEND_M = 0.0035;
/** Length over which the water at speed smears the view along the airflow, m on the glass: thin and heavy rain. */
export const SMEAR_M: readonly [number, number] = [0.001, 0.004];
/** Share of the direction away from the glazing's centre line added to the airflow in the hail's frame. */
export const STREAM_OUTWARD = 0.4;
/** Density of the small beads that stay on the glass at speed. */
/** Share of the view the mist on the wet glass hides, at full rain. */
export const MIST_VEIL = 0.3;
export const BEAD_FLYING_SHARE = 0.05;
/** Scene within this depth behind the glass is the airframe holding it: no water drawn over it or shown through drops, m. */
export const BACKING_M = 0.15;
/** Radius at which the water's chart is to scale across, and how far its fore-and-aft axis lies below the glazing's centre, m. */
export const CHART_R_M = 0.7;
export const CHART_R_FALL_M = 1.1;
export const AXIS_BELOW_M = 0.75;
/** Reach of the aerodynamic shadow below the pixel (the sill) and to its sides (the posts), m. */
export const SHADOW_SILL_M = 0.025;
export const SHADOW_POST_M = 0.012;
/** Seconds between searches of the aircraft for its glazing while none is found. */
const GLASS_SEARCH_S = 1;

const GLASS_VERT = /* glsl */ `
uniform mat4 uGlassToRoot;
varying vec3 vRoot;
varying vec2 vUv;
varying float vViewZ;
varying vec3 vNormalRoot;
void main() {
  vUv = uv;
  vNormalRoot = mat3(uGlassToRoot) * normal;
  vRoot = (uGlassToRoot * vec4(position, 1.0)).xyz;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewZ = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const GLASS_FRAG = /* glsl */ `
${DEPTH_GLSL}
uniform sampler2D uScene;
uniform sampler2D uDepth;
uniform sampler2D uAlphaMap;
uniform vec2 uResolution;
uniform float uPixelAngle;
uniform vec3 uEye;            // camera, aircraft-root frame (x right, y up, z aft)
uniform vec3 uOrigin;         // fixed point of the glass frame (the glazing's bounding-box centre)
uniform vec3 uGravity;        // unit, root frame
uniform vec3 uAirflow;        // unit air velocity relative to the aircraft, root frame
uniform mat4 uRootToClip;
uniform float uAirShare;
uniform float uWet;
uniform float uRain;          // 0..1, how hard it rains (WindscreenWater.intensity)
uniform float uSnow;
uniform float uHailFall;      // strikes per m^2 and s on glass facing straight up (n v_t)
uniform float uHailAir;       // strikes per m^2 and s on glass facing straight into the airflow (n v)
uniform float uHailSize;      // splash radius, m
uniform float uSlush;
uniform float uTime;
uniform float uRunPhase;
uniform float uGrainPhase;
uniform vec3 uAmbient;
uniform vec3 uVeil;           // light of the low sky, the colour of the mist on the glass
uniform vec3 uSun;
uniform int uCracks;
uniform vec4 uCrackA[${MAX_CRACKS}];  // centre (root frame), radius m
uniform vec4 uCrackB[${MAX_CRACKS}];  // seed, size, unused, unused
uniform float uCrackLevel;
uniform float uLaminated;             // 1: laminated glass (arcs between the radial cracks)
varying vec3 vRoot;
varying vec2 vUv;
varying float vViewZ;
varying vec3 vNormalRoot;

const float TAU = 6.28318531;

uvec4 pcg4d(uvec4 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> 16u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return v;
}
vec4 hash4(ivec2 c, uint layer, uint k) {
  return vec4(pcg4d(uvec4(uvec2(c + 32768), layer, k)) >> 16u) * (1.0 / 65536.0);
}

// A drop found on the glass: coverage, offset of the pixel from its centre (glass-plane metres, root frame) and
// its radius.
float dropCover = 0.0;
vec3 dropOff = vec3(0.0);
float dropR = 1.0;
void takeDrop(float cover, vec3 off, float r) {
  if (cover > dropCover) { dropCover = cover; dropOff = off; dropR = r; }
}

// Water that bends the view without inverting it (rivulets, tails): displacement on the glass (m, root frame), its
// cover, and its shading at the edges (a dark side and a bright one).
vec3 bend = vec3(0.0);
float rillCover = 0.0;
float rillShade = 0.0;
void takeRill(float cover, float u, vec3 across) {
  if (cover <= rillCover) return;
  rillCover = cover;
  bend = -across * (u * ${RILL_BEND_M.toFixed(4)});
  rillShade = u;
}
// The water's coordinates on the glass (chart): one smooth, single-valued pair over the whole canopy, x across the
// flow and y along it, so no pattern breaks at the edges of the mesh or swirls with its curvature. Their gradients on
// the glass give the flow frame (ax, ay) and the metres per unit: chartM turns a small offset into metres on the glass.
vec3 ax, ay;
vec3 chartK = vec3(1.0, 1.0, 0.0); // units per metre across, along; along-units per metre across (skew)
void setChart(vec3 gB, vec3 gA, vec3 n) {
  gB -= dot(gB, n) * n;
  gA -= dot(gA, n) * n;
  float b = max(length(gB), 0.2);
  ax = gB / max(length(gB), 1e-4);
  ay = cross(n, ax);
  if (dot(ay, gA) < 0.0) ay = -ay;
  chartK = vec3(b, max(dot(gA, ay), 0.25), clamp(dot(gA, ax), -2.0, 2.0));
}
vec2 chartM(vec2 d) {
  float x = d.x / chartK.x;
  return vec2(x, (d.y - x * chartK.z) / chartK.y);
}

// White of the splash crowns.
float crown = 0.0;

// How far a site hashed e is there at a density: it fades in and out as the density passes it, not at once.
float present(float density, float e) { return clamp((density - e) / 0.06, 0.0, 1.0); }

// Rain striking the glass: per cell and cycle one drop that lands with a spreading crown and, as the airflow share
// rises, is driven along the motion (ay) faster and faster, thinning into a tail. The path stays within its cell.
void impacts(vec2 qa, vec2 cell, float life, float rMax, uint layer, float p, float pxM) {
  float ci = floor(qa.x / cell.x);
  float shift = hash4(ivec2(int(ci), 5), layer, 0u).x;
  float gl = qa.y / cell.y + shift;
  ivec2 c = ivec2(int(ci), int(floor(gl)));
  vec4 h = hash4(c, layer, 1u);
  float T = life * (0.7 + 0.6 * h.w);
  float cyc = uTime / T + h.z;
  vec4 e = hash4(c, layer, uint(int(floor(cyc)) & 4095) + 2u);
  if (e.x >= p) return;
  float t = fract(cyc);
  float r = rMax * (0.45 + 0.55 * e.y * e.y);
  vec2 pos = vec2(fract(qa.x / cell.x), fract(gl)) * cell;
  float cx = cell.x * 0.5 + (e.z - 0.5) * (cell.x - 5.0 * r);
  float y0 = 2.5 * r + 0.25 * cell.y * e.w;
  float k = clamp((t - 0.1) / 0.9, 0.0, 1.0);
  float run = (cell.y - y0 - 3.0 * r) * k * k * uAirShare;
  float x = cx + min(0.3 * r + 0.002, 0.15 * cell.x) * sin((pos.y - y0) * 55.0 + TAU * h.x) * smoothstep(0.0, 0.03, pos.y - y0);
  vec2 d = chartM(vec2(pos.x - x, pos.y - y0 - run));
  // The crown: a ring that opens in the first ${(0.07).toFixed(2)} s.
  float ts = t * T / 0.07;
  if (ts < 1.0) {
    float ring = r * (1.0 + 1.4 * ts);
    float dr = abs(length(d) - ring);
    crown = max(crown, clamp((0.35 * r * (1.0 - ts) + 0.5 / pxM - dr) * pxM, 0.0, 1.0) * (1.0 - ts));
  }
  float out1 = 1.0 - smoothstep(0.8, 1.0, t);
  // The tail, narrowing toward where the drop landed and breaking up with age.
  if (run > r && d.y < 0.0 && pos.y > y0) {
    float s = (pos.y - y0) / run;
    float w = 0.55 * r * smoothstep(0.0, 1.0, s) * (0.8 + 0.2 * sin(pos.y * 420.0 + TAU * h.y));
    float cov = clamp((w - abs(d.x)) * pxM + 0.5, 0.0, 1.0) * out1 * smoothstep(0.35 * k, 0.35 * k + 0.3, s);
    takeRill(cov, clamp(d.x / max(w, 0.5 / pxM), -1.0, 1.0), ax);
  }
  float rd = r * mix(1.0, 0.7, k * uAirShare);
  vec2 dl = vec2(d.x, d.y / (1.0 + 0.8 * k * uAirShare));
  takeDrop(clamp((rd - length(dl)) * pxM + 0.5, 0.0, 1.0) * out1, dl.x * ax + dl.y * ay, rd);
}

// The fine drops: about a millimetre across and by the hundred, which make the look of a wet windscreen together. Each
// is a wide-angle lens that shows mostly the sky, so they are bright grains over trees and ground and vanish against
// the sky. One per cell and cycle; its cover keeps the drop's area where it is smaller than a pixel, so the grain does
// not shimmer. push: how far along the flow it creeps within its cell in its life.
float fine = 0.0;
float fineKey = 0.0;
float mist = 0.0;
void fineDrops(vec2 qc, vec2 cell, uint layer, float density, float rMax, float life, float push, float stretch, float pxM) {
  vec2 g = qc / cell;
  float ci = floor(g.x);
  g.y += hash4(ivec2(int(ci), 3), layer, 0u).x;
  ivec2 c = ivec2(int(ci), int(floor(g.y)) & 511);
  vec4 h = hash4(c, layer, 1u);
  float cyc = uTime / (life * (0.6 + 0.8 * h.w)) + h.z;
  vec4 e = hash4(c, layer, uint(int(floor(cyc)) & 4095) + 2u);
  if (e.x >= density) return;
  float age = fract(cyc);
  float r = rMax * (0.45 + 0.55 * e.y * e.y);
  vec2 f = vec2(fract(g.x), fract(g.y));
  vec2 ctr = vec2(0.2 + 0.6 * e.z, 0.2 + 0.6 * mix(e.w, 0.4 * e.w + 0.6 * age * age, push));
  vec2 d = chartM((f - ctr) * cell);
  d.y /= 1.0 + stretch * uAirShare * h.y;
  float rp = r * pxM;
  float ep = max(rp, 0.75);
  float a = min(1.0, rp * rp / (ep * ep));
  float cov = a * (1.0 - smoothstep(ep - 0.5, ep + 0.6, length(d) * pxM)) * smoothstep(0.0, 0.04, age) * (1.0 - smoothstep(0.8, 1.0, age)) * present(density, e.x);
  if (cov > fine) { fine = cov; fineKey = h.x; }
}

// Tracks: a drop lands, runs a short way up the glass and stops, wiping the mist from its path; the path, fixed on the
// glass, mists over again. One per cell and cycle. The cycle is counted in the grain phase (n of them in its wrap), so
// more air runs the drops faster.
float wiped = 0.0;
void tracks(vec2 qc, vec2 cell, uint layer, float density, float w0, float pxM) {
  float ci = floor(qc.x / cell.x);
  float gl = qc.y / cell.y + hash4(ivec2(int(ci), 9), layer, 0u).x;
  ivec2 c = ivec2(int(ci), int(floor(gl)));
  vec4 h = hash4(c, layer, 1u);
  float n = 14.0 + floor(9.0 * h.w);
  float cyc = uGrainPhase * n / ${GRAIN_WRAP_M.toFixed(8)} + h.z;
  float ix = floor(cyc);
  vec4 e = hash4(c, layer, uint(int(ix - n * floor(ix / n))) + 2u);
  if (e.x >= density) return;
  float here = present(density, e.x);
  float t = fract(cyc);
  vec2 pos = vec2(fract(qc.x / cell.x), fract(gl)) * cell;
  float len = cell.y * (0.3 + 0.5 * e.y) * mix(0.5, 1.0, uAirShare);
  float y0 = cell.y * 0.05 + (cell.y * 0.88 - len) * e.w;
  float cx = cell.x * (0.25 + 0.5 * e.z) + 0.0004 * sin(pos.y * 130.0 + TAU * h.x) + 0.00016 * sin(pos.y * 390.0 + TAU * h.y);
  float k = clamp(t / 0.2, 0.0, 1.0);
  float head = y0 + len * k * (2.0 - k);
  vec2 d = chartM(vec2(pos.x - cx, 0.0));
  float dy = (pos.y - head) / chartK.y;
  float s = (pos.y - y0) / len;
  if (s > 0.0 && pos.y < head) {
    float tp = 0.2 * (1.0 - sqrt(max(0.0, 1.0 - s)));
    float w = w0 * (0.7 + 0.6 * h.y) * smoothstep(0.0, 0.15, s) * (0.85 + 0.15 * sin(pos.y * 700.0 + TAU * e.z));
    // Thinner than a pixel it keeps its area.
    float wp = max(w * pxM, 0.5);
    float cov = min(1.0, w * pxM / wp) * clamp(wp - abs(d.x) * pxM + 0.5, 0.0, 1.0);
    wiped = max(wiped, cov * here * (1.0 - smoothstep(0.25, 1.0, (t - tp) / (1.0 - tp))));
  }
  // The drop at its head: most are spent in the track and hardly show, a few stay as bright drops where they stop.
  float left = smoothstep(0.55, 1.0, fract(h.w * 7.0 + e.y));
  float rp = w0 * (0.8 + 0.7 * left) * pxM, ep = max(rp, 0.75);
  float cov = min(1.0, rp * rp / (ep * ep)) * (1.0 - smoothstep(ep - 0.5, ep + 0.6, length(vec2(d.x, dy / 1.3)) * pxM)) * here * mix(0.22, 0.9, left) * smoothstep(0.0, 0.03, t) * (1.0 - smoothstep(mix(0.15, 0.4, left), mix(0.4, 0.9, left), t));
  if (cov > fine) { fine = cov; fineKey = 0.76 * h.x; }
}

// Value noise with its gradient (x: value, yz: gradient per cell), repeating after wrapY cells in y.
vec3 noiseG(vec2 p, int wrapY, uint layer) {
  vec2 i = floor(p), f = p - i;
  int y0 = int(i.y) - wrapY * int(floor(i.y / float(wrapY)));
  int y1 = y0 + 1 == wrapY ? 0 : y0 + 1;
  vec2 u = f * f * (3.0 - 2.0 * f), du = 6.0 * f * (1.0 - f);
  float a = hash4(ivec2(int(i.x), y0), layer, 0u).x, b = hash4(ivec2(int(i.x) + 1, y0), layer, 0u).x;
  float c = hash4(ivec2(int(i.x), y1), layer, 0u).x, d = hash4(ivec2(int(i.x) + 1, y1), layer, 0u).x;
  float k = a - b - c + d;
  return vec3(a + (b - a) * u.x + (c - a) * u.y + k * u.x * u.y, du * vec2(b - a + k * u.y, c - a + k * u.x));
}

// The scene at a displaced point of the glass, or straight behind where that would read the cabin.
vec3 sceneAt(vec2 uv, vec2 own) {
  uv = clamp(uv, vec2(0.001), vec2(0.999));
  float d = texture2D(uDepth, uv).r;
  if (!isSky(d) && viewZFromDepth(d) < vViewZ + ${BACKING_M.toFixed(2)}) uv = own;
  return texture2D(uScene, uv).rgb;
}

// Sitting drops on a grid of cell size s in the chart in force.
void beads(vec2 q, float s, uint layer, float density, float pxM) {
  if (density <= 0.0) return;
  vec2 g = q / s;
  ivec2 c = ivec2(int(floor(g.x)), int(floor(g.y)) & 511);
  vec2 f = fract(g);
  vec4 h = hash4(c, layer, 0u);
  float life = ${DROP_LIFE_S.toFixed(1)} * (0.6 + 0.8 * h.w);
  float cyc = uTime / life + h.z;
  vec4 e = hash4(c, layer, uint(int(floor(cyc)) & 1023));
  float age = fract(cyc);
  if (e.x >= density) return;
  // Drops grow as the rain feeds them.
  float r = s * (0.12 + 0.3 * e.y * e.y) * mix(0.55, 1.0, sqrt(age));
  // Within its cell where the chart packs the cells closer.
  r = min(r, 0.42 * s / max(chartK.x, chartK.y));
  vec2 ctr = vec2(0.5) + (e.zw - 0.5) * max(vec2(0.0), 0.95 - 2.0 * r * chartK.xy / s);
  vec2 d = chartM((f - ctr) * s);
  float dist = length(d);
  float fade = smoothstep(0.0, 0.02, age) * (1.0 - smoothstep(0.85, 1.0, age)) * present(density, e.x);
  float cover = clamp((r - dist) * pxM + 0.5, 0.0, 1.0) * fade;
  takeDrop(cover, d.x * ax + d.y * ay, r);
}

// Window coverage at uv, 0 outside the texture.
float coverAt(vec2 uv) {
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 0.0;
  return texture2D(uAlphaMap, uv).g;
}

// 1 where the glass ends at texture coordinates uv / screen position sp: no window coverage, or the scene there in
// front of the glass (the coaming, a post, the cabin) by more than 3 cm. viewZ: the glass pixel's depth.
float glassEnds(vec2 uv, vec2 sp, float viewZ) {
  if (coverAt(uv) < 0.5) return 1.0;
  if (any(lessThan(sp, vec2(0.0))) || any(greaterThan(sp, vec2(1.0)))) return 0.0;
  float d = texture2D(uDepth, sp).r;
  return (!isSky(d) && viewZFromDepth(d) < viewZ - 0.03) ? 1.0 : 0.0;
}

// Bright crack line: anti-aliased coverage of a line at distance dM (m) with width wPx (px).
float lineAA(float dM, float wPx, float pxM) {
  return clamp(0.5 * wPx + 0.5 - dM * pxM, 0.0, 1.0);
}

void main() {
  // The glass normal from the position's derivatives, before any fragment of the quad is discarded (derivatives
  // are undefined after a discard).
  vec3 P = vRoot;
  vec3 dPx = dFdx(P), dPy = dFdy(P);
  vec2 dUx = dFdx(vUv), dUy = dFdy(vUv);
  vec3 N = normalize(cross(dPx, dPy));
  if (texture2D(uAlphaMap, vUv).g < 0.5) discard;
  vec2 suv = gl_FragCoord.xy / uResolution;
  float sd = texture2D(uDepth, suv).r;
  float sceneZ = isSky(sd) ? 1e9 : viewZFromDepth(sd);
  if (sceneZ < vViewZ - 0.01) discard;
  if (dot(N, uEye - P) < 0.0) N = -N;
  // Pixels per metre on the glass at this distance.
  float pxM = 1.0 / max(vViewZ * uPixelAngle, 1e-6);
  // The glass frame: up the glass (or forward where the glass faces up) and across it.
  vec3 up = vec3(0.0, 1.0, 0.0) - N.y * N;
  if (dot(up, up) < 0.04) up = vec3(0.0, 0.0, -1.0) - N.z * N;
  vec3 gy = normalize(up);
  vec3 gx = cross(N, gy);
  vec3 rel = P - uOrigin;
  vec2 q = vec2(dot(rel, gx), dot(rel, gy));
  // Screen (scrUp, scrRight, in screen-texture units) and texture-coordinate (uvUp, uvRight) steps per metre up and
  // across the glass, from the screen derivatives of the glass position and the texture coordinates: where the
  // window ends near the pixel (its coverage ends, or the airframe or cabin hides the glass).
  vec2 qdx = vec2(dot(dPx, gx), dot(dPx, gy)), qdy = vec2(dot(dPy, gx), dot(dPy, gy));
  float det = qdx.x * qdy.y - qdx.y * qdy.x;
  bool haveUv = abs(det) > 1e-14;
  // Pixels per metre on the glass in its most foreshortened direction: lines drawn with it stay at least their width
  // in pixels where the glass is seen at a grazing angle.
  float jj = dot(qdx, qdx) + dot(qdy, qdy);
  float pxL = haveUv ? min(pxM, inversesqrt(max(0.5 * (jj + sqrt(max(jj * jj - 4.0 * det * det, 0.0))), 1e-14))) : pxM;
  vec2 dUp = haveUv ? vec2(-qdy.x, qdx.x) / det : vec2(0.0);
  vec2 dRight = haveUv ? vec2(qdy.y, -qdx.y) / det : vec2(0.0);
  vec2 uvUp = dUp.x * dUx + dUp.y * dUy;
  vec2 uvRight = dRight.x * dUx + dRight.y * dUy;
  // The screen steps from the projection itself (the derivatives' sign convention in y need not match the screen's).
  vec4 cP = uRootToClip * vec4(P, 1.0);
  vec4 cU = uRootToClip * vec4(P + 0.01 * gy, 1.0);
  vec4 cR = uRootToClip * vec4(P + 0.01 * gx, 1.0);
  vec2 scrUp = 50.0 * (cU.xy / cU.w - cP.xy / cP.w);
  vec2 scrRight = 50.0 * (cR.xy / cR.w - cP.xy / cP.w);
  // The drops' motion on the glass: down under gravity, along the airflow at speed, and on glass facing the airflow
  // outward from the glazing's centre line.
  vec3 gv = uGravity - dot(uGravity, N) * N;
  vec3 av = uAirflow - dot(uAirflow, N) * N;
  float facing = smoothstep(0.3, 0.7, dot(uAirflow, N));
  vec3 avOut = av + ${STREAM_OUTWARD.toFixed(2)} * clamp(q.x / 0.08, -1.0, 1.0) * facing * gx;
  vec3 mv = mix(normalize(gv + 1e-5 * gy), normalize(avOut + 1e-5 * gy), uAirShare);
  vec3 my = normalize(mv + 1e-5 * gy);
  vec3 mx = cross(N, my);
  vec2 qm = vec2(dot(rel, mx), dot(rel, my));

  vec4 scene = texture2D(uScene, suv);
  vec3 col = scene.rgb;

  // The water sheet at speed: its displacement of the view and its shading, and the smear of the view along the flow.
  vec3 sheetBend = vec3(0.0);
  float sheetShade = 0.0;
  vec3 smear = vec3(0.0);
  // The airframe right behind the glass (the roof edge, a post outside the cabin) carries no visible water: it would
  // look like water on the trim.
  bool backed = sceneZ < vViewZ + ${BACKING_M.toFixed(2)};
  // The water's own frame, from the smooth surface normal: the triangle's (N) broke the sheet and the streaks at every
  // edge of the mesh. The snow, hail and cracks keep N.
  vec3 Nw = dot(vNormalRoot, vNormalRoot) > 0.1 ? normalize(vNormalRoot) : N;
  if (dot(Nw, N) < 0.0) Nw = -Nw;
  // Under gravity: fall lines away from a vertical axis through the canopy (down a side window, down and forward on a
  // raked windscreen, outward on a roof window). At speed: streamlines away from a fore-and-aft axis below the sill
  // (up and outward on the windscreen, aft along the side windows), a fixed pattern in the airframe, so it does not
  // swing with the angle of attack.
  vec2 hv = vec2(rel.x, rel.z - 0.25);
  float hr = max(length(hv), 0.05);
  vec2 qg = vec2(${CHART_R_FALL_M.toFixed(2)} * atan(hv.x, -hv.y), -rel.y + 0.4 * hr);
  vec3 gBg = ${CHART_R_FALL_M.toFixed(2)} * vec3(-hv.y, 0.0, hv.x) / (hr * hr);
  vec3 gAg = vec3(0.4 * hv.x / hr, -1.0, 0.4 * hv.y / hr);
  vec2 av2 = vec2(P.x, rel.y + ${AXIS_BELOW_M.toFixed(2)});
  float ar = max(length(av2), 0.05);
  vec2 qa = vec2(${CHART_R_M.toFixed(2)} * atan(av2.x, av2.y), 0.8 * P.z + 0.6 * ar);
  vec3 gBa = ${CHART_R_M.toFixed(2)} * vec3(av2.y, -av2.x, 0.0) / (ar * ar);
  vec3 gAa = vec3(0.6 * av2 / ar, 0.8);
  // Screen steps along the smooth frame, for the water's offsets: the derivatives' frame flips between pixel blocks at
  // the edge of the glass.
  vec3 wUp = vec3(0.0, 1.0, 0.0) - Nw.y * Nw;
  if (dot(wUp, wUp) < 0.04) wUp = vec3(0.0, 0.0, -1.0) - Nw.z * Nw;
  vec3 wy = normalize(wUp);
  vec3 wx = cross(Nw, wy);
  vec4 cW = uRootToClip * vec4(P + 0.01 * wy, 1.0);
  vec4 cX = uRootToClip * vec4(P + 0.01 * wx, 1.0);
  vec2 wetUp = 50.0 * (cW.xy / cW.w - cP.xy / cP.w);
  vec2 wetRight = 50.0 * (cX.xy / cX.w - cP.xy / cP.w);
  if (uWet > 0.0 && !backed) {
    // Beads stay where the airflow does not reach: next to the sill and the posts.
    float shadow = 0.0;
    if (uAirShare > 0.0 && haveUv) {
      float m = ${SHADOW_POST_M.toFixed(3)};
      shadow = max(glassEnds(vUv - uvUp * ${SHADOW_SILL_M.toFixed(3)}, suv - scrUp * ${SHADOW_SILL_M.toFixed(3)}, vViewZ),
                   max(glassEnds(vUv - uvRight * m, suv - scrRight * m, vViewZ), glassEnds(vUv + uvRight * m, suv + scrRight * m, vViewZ)));
    }
    // The sitting drops give way to sliding ones already in an idling engine's slipstream.
    float still = max(1.0 - smoothstep(0.02, 0.15, uAirShare), 0.85 * shadow);
    // Runners (parked and slow): a heavy drop sliding down a path fixed on the glass, taking up the beads in its way.
    // The glass behind it is clear and beads over again along the cell. Gravity chart.
    setChart(gBg, gAg, Nw);
    vec2 qr = qg;
    // The least slipstream holds them up: none slide down against it.
    float slow = 1.0 - smoothstep(0.02, 0.3, uAirShare);
    float clear = 0.0;
    if (slow > 0.0) {
      float cw = ${RUNNER_COL_M.toFixed(4)};
      float cl = ${RUNNER_CELL_M.toFixed(6)};
      float ci = floor(qr.x / cw);
      vec4 hc = hash4(ivec2(int(ci), 7), 3u, 0u);
      // Stick and slip: each column hurries and waits as it goes (never backwards).
      float ph = uRunPhase + 0.05 * sin(TAU * (uRunPhase * ${(11 / RUN_WRAP_M).toFixed(8)} + hc.y));
      float g = (qr.y - ph) / cl + hc.x;
      int cy = int(floor(g));
      cy -= 16 * int(floor(float(cy) / 16.0));
      vec4 e = hash4(ivec2(int(ci), cy), 3u, 1u);
      float dens = uWet * (0.1 + 0.9 * uRain) * slow;
      if (e.x < dens) {
        float here = min(slow, present(dens, e.x));
        float r = ${RUNNER_R_M.toFixed(4)} * (0.65 + 0.35 * e.y);
        float x = (ci + 0.3 + 0.4 * hc.z) * cw + 0.0035 * sin(qr.y * 31.0 + TAU * hc.w) + 0.0015 * sin(qr.y * 97.0 + TAU * hc.y);
        float behind = (0.96 - fract(g)) * cl;
        vec2 d = chartM(vec2(qr.x - x, -behind));
        float dx = d.x;
        // Wider at the bottom, drawn out upward.
        vec2 dl = vec2(dx, d.y < 0.0 ? d.y / 1.7 : d.y);
        takeDrop(clamp((r - length(dl)) * pxM + 0.5, 0.0, 1.0) * here, dl.x * ax + dl.y * ay, r);
        if (behind > 0.0) {
          float along = behind / cl;
          clear = clamp((1.25 * r - abs(dx)) * pxM + 0.5, 0.0, 1.0) * (1.0 - smoothstep(0.35, 0.9, along)) * here;
          float w = r * 0.5 * (1.0 - smoothstep(0.0, 0.5, along)) * (0.75 + 0.25 * sin(qr.y * 300.0 + TAU * e.z));
          takeRill(clamp((w - abs(dx)) * pxM + 0.5, 0.0, 1.0) * step(0.02 * cl, behind) * step(0.0005, w) * here, clamp(dx / max(w, 0.5 / pxM), -1.0, 1.0), ax);
        }
      }
    }
    float seat = still * (1.0 - clear);
    beads(qg, 0.0036, 1u, uWet * 0.8 * seat, pxM);
    beads(qg + 0.37, 0.0075, 2u, uWet * 0.45 * seat, pxM);
    if (uAirShare > 0.0) beads(qg + 0.71, 0.004, 12u, uWet * ${BEAD_FLYING_SHARE.toFixed(2)} * uAirShare, pxM);
    setChart(gBa, gAa, Nw);
    // The fine drops: two sizes that sit and creep, and one that slides with the flow.
    // Patchy, not evenly strewn.
    float many = uWet * (0.3 + 0.9 * sqrt(uRain)) * (0.85 + 0.35 * sin(qa.x * 31.0 + 3.0 * sin(qa.y * 17.0)) * sin(qa.y * 23.0 + 2.0 * sin(qa.x * 13.0)));
    float live = mix(7.0, 4.0, uAirShare);
    // Sliding drops are the most of them in an idling engine's slipstream; more air leaves the drops of the tracks.
    float sit = 1.0 - 0.8 * smoothstep(0.0, 0.15, uAirShare);
    float sliding = smoothstep(0.0, 0.15, uAirShare) * (1.0 - smoothstep(0.2, 0.6, uAirShare));
    fineDrops(qa, vec2(0.0024, 0.0034), 21u, 0.95 * many * sit, 0.0009, live, uAirShare, 1.3, pxM);
    fineDrops(qa + vec2(0.23, 0.11), vec2(0.0046, ${(RUN_WRAP_M / 512).toFixed(6)}), 22u, 0.95 * many * sit, 0.0012, 1.4 * live, uAirShare, 1.3, pxM);
    if (sliding > 0.0) {
      fineDrops(vec2(qa.x + 0.47, qa.y - uGrainPhase), vec2(0.0042, ${(GRAIN_WRAP_M / 512).toFixed(8)}), 23u, 1.3 * many * sliding, 0.0012, 2.0 * live, 0.0, 2.2, pxM);
      fineDrops(vec2(qa.x + 0.19, qa.y - 0.6 * uGrainPhase), vec2(0.0034, ${(GRAIN_WRAP_M * 0.6 / 512).toFixed(8)}), 25u, 1.3 * many * sliding, 0.001, 2.0 * live, 0.0, 1.6, pxM);
      // A few larger beads among them.
      beads(vec2(qa.x + 0.61, qa.y - uGrainPhase), ${(RUN_WRAP_M / 512).toFixed(8)}, 26u, 0.07 * uWet * sliding * (1.0 - 0.8 * uAirShare), pxM);
    }
    // Mist: the finest spray, a pale mottled veil fixed on the glass; how much depends on the rain, not on the air.
    vec2 qf = vec2(P.x + 0.5 * P.z, P.y - 0.6 * P.z), qm1 = qf / 0.0045, qm2 = qf / 0.0017;
    float mottle = (noiseG(qm1, 4096, 27u).x - 0.5) * smoothstep(0.4, 1.0, 0.0045 * pxM) + 0.9 * (noiseG(qm2 + 3.7, 4096, 28u).x - 0.5) * smoothstep(0.4, 1.0, 0.0017 * pxM);
    mist = uWet * (0.55 + 0.45 * sqrt(uRain)) * (1.0 + 0.9 * mottle);
    if (uAirShare > 0.0) {
      float run = uWet * smoothstep(0.02, 0.2, uAirShare) * (0.35 + 0.65 * sqrt(uRain));
      tracks(qa, vec2(0.0037, 0.028), 30u, run, 0.0006, pxM);
      tracks(qa + vec2(0.23, 0.11), vec2(0.0049, 0.041), 31u, run, 0.0007, pxM);
      tracks(qa + vec2(0.57, 0.31), vec2(0.0083, 0.062), 32u, 0.7 * run, 0.0009, pxM);
    }
    // Impacts: small and many, middling, and the fat drops of heavy rain.
    float hit = uWet * mix(0.35, 0.15, uAirShare);
    impacts(qa, vec2(0.007, 0.05), 0.4, 0.0011, 13u, hit * (0.2 + 0.8 * uRain), pxM);
    impacts(qa + vec2(0.31, 0.17), vec2(0.017, 0.12), 0.6, 0.0017, 14u, hit * (0.06 + 0.6 * uRain), pxM);
    impacts(qa + vec2(0.57, 0.41), vec2(0.036, 0.2), 0.7, 0.0028, 15u, hit * max(0.0, uRain - 0.25) * 0.8, pxM);
    if (uAirShare > 0.0) {
      // Rivulets: two layers of columns, scrolled by the phase along paths fixed on the glass.
      float clS = ${(RUN_WRAP_M / 9).toFixed(6)};
      for (int L = 0; L < 2; L++) {
        float cwS = ${STREAM_COL_M.toFixed(3)} * (1.0 + 0.7 * float(L));
        float qx = qa.x + 0.013 * float(L);
        float ci = floor(qx / cwS);
        uint lay = 10u + 10u * uint(L);
        vec4 hs = hash4(ivec2(int(ci), 13), lay, 0u);
        float gS = (qa.y - uRunPhase) / clS + hs.x;
        int cyi = int(floor(gS));
        cyi -= 9 * int(floor(float(cyi) / 9.0));
        vec4 es = hash4(ivec2(int(ci), cyi), lay, 1u);
        float dens = uWet * uAirShare * 0.12 * uRain * uRain;
        if (es.x < dens) {
          float cx = (ci + 0.3 + 0.4 * hs.y) * cwS + 0.0035 * sin(qa.y * 40.0 + TAU * hs.z) + 0.0013 * sin(qa.y * 130.0 + TAU * hs.w);
          float Ls = 0.12 + 0.3 * es.y;
          float back = Ls + (clS - Ls - 0.004) * es.z - fract(gS) * clS;
          float dx = (qx - cx) / chartK.x;
          if (back > 0.0 && back < Ls) {
            float w = 0.5 * ${STREAM_WIDTH_M.toFixed(4)} * (0.7 + 0.7 * es.w) * (1.0 - 0.6 * back / Ls) * (0.85 + 0.15 * sin(back * 210.0 + TAU * es.w)) * smoothstep(0.0, 0.004, back);
            float cov = clamp((max(w, 0.5 / pxM) - abs(dx)) * pxM + 0.5, 0.0, 1.0) * (1.0 - smoothstep(0.6 * Ls, Ls, back)) * present(dens, es.x);
            takeRill(cov, clamp(dx / max(w, 0.5 / pxM), -1.0, 1.0), ax);
          }
        }
      }
      // The sheet: a rippled film running with the airflow, its slope bending the view.
      float sheet = uAirShare * uWet * uRain;
      vec2 qs = vec2(qa.x, qa.y - uRunPhase);
      vec3 n1 = noiseG(vec2(qs.x * 55.0, qs.y * ${(40 / RUN_WRAP_M).toFixed(8)}), 40, 16u);
      vec3 n2 = noiseG(vec2(qs.x * 130.0 + 7.3, qs.y * ${(112 / RUN_WRAP_M).toFixed(8)}), 112, 17u);
      vec2 slope = n1.yz + 0.5 * n2.yz;
      sheetBend = (slope.x * ax + slope.y * ay) * sheet * ${SHEET_BEND_M.toFixed(4)};
      sheetShade = sheet * 0.07 * slope.x;
      smear = ay * uAirShare * uWet * mix(${SMEAR_M[0].toFixed(4)}, ${SMEAR_M[1].toFixed(4)}, uRain);
    }
  }

  vec3 lit = uAmbient + uSun;
  float white = 0.0;
  // Ice is brighter than what lies behind the glass under the same light: at least SPLASH_OVER_SCENE times it.
  vec3 whiteCol = lit;
  vec3 iceCol = max(lit, ${SPLASH_OVER_SCENE.toFixed(2)} * scene.rgb);
  float ice = 0.0;

  if (uSnow > 0.0) {
    float s = 0.007;
    vec2 g = q / s;
    ivec2 c = ivec2(floor(g));
    vec2 f = fract(g);
    vec4 h = hash4(c, 4u, 0u);
    float life = ${SNOW_LIFE_S.toFixed(1)} * mix(1.0, 0.3, uAirShare) * (0.6 + 0.8 * h.w);
    float cyc = uTime / life + h.z;
    vec4 e = hash4(c, 4u, uint(int(floor(cyc)) & 1023) + 9u);
    float age = fract(cyc);
    if (e.x < uSnow * 0.6 * (1.0 - 0.6 * uAirShare)) {
      float r = s * (0.18 + 0.22 * e.y);
      vec2 ctr = vec2(0.5) + (e.zw - 0.5) * (1.0 - 2.0 * r / s - 0.05);
      vec2 d = (f - ctr) * s;
      // A ragged flake outline that shrinks as it melts.
      float ang = atan(d.y, d.x);
      float rag = 1.0 + 0.25 * sin(6.0 * ang + TAU * e.z) * sin(3.0 * ang + TAU * e.w);
      float melt = smoothstep(0.6, 1.0, age);
      float rf = r * rag * (1.0 - 0.5 * melt);
      float flake = clamp((rf - length(d)) * pxM + 0.5, 0.0, 1.0) * smoothstep(0.0, 0.03, age);
      white = max(white, flake * 0.85 * (1.0 - melt));
      // The melt water stays as a drop.
      takeDrop(clamp((r * 0.6 - length(d)) * pxM + 0.5, 0.0, 1.0) * melt * (1.0 - smoothstep(0.95, 1.0, age)), d.x * gx + d.y * gy, r * 0.6);
    }
  }

  // Hail strikes: the fall part on glass facing up, the airspeed part on glass facing the airflow (N faces the
  // cabin, so the outward normal is -N).
  float hailRate = uHailFall * max(0.0, dot(uGravity, N)) + uHailAir * max(0.0, dot(uAirflow, N));
  if (hailRate > 0.0) {
    // Cells along the drops' motion (the airflow at speed), longer along it as the splash stretches.
    float stretch = 1.0 + 3.0 * uAirShare;
    vec2 s = vec2(0.04, 0.04 * stretch);
    vec2 g = qm / s;
    ivec2 c = ivec2(floor(g));
    vec2 f = fract(g);
    vec4 h = hash4(c, 5u, 0u);
    // One strike per cell and cycle: the splash for HAIL_SPLASH_S, then a wet spot for the rest of the cycle.
    float cycleS = ${HAIL_WET_S.toFixed(2)} * mix(1.0, 0.35, uAirShare);
    float cyc = uTime / cycleS + h.z;
    vec4 e = hash4(c, 5u, uint(int(floor(cyc)) & 4095) + 3u);
    float tS = fract(cyc) * cycleS;
    float p = 1.0 - exp(-hailRate * s.x * s.y * cycleS);
    if (e.x < p) {
      float r = uHailSize * (0.6 + 0.8 * e.y);
      float len = r * stretch;
      vec2 ctr = vec2(0.5 + (e.z - 0.5) * (1.0 - 2.0 * min(r / s.x, 0.45)), 0.5 + (e.w - 0.5) * (1.0 - 2.0 * min(len / s.y, 0.45)));
      vec2 d = (f - ctr) * s;
      float age = tS / ${HAIL_SPLASH_S.toFixed(3)};
      if (age < 1.0) {
        // The spray streaks downstream of the impact at speed: the along-motion offset is shortened by the stretch.
        vec2 ds = vec2(d.x, (d.y - 0.5 * (len - r)) / stretch);
        float dist = length(ds);
        float ang = atan(ds.y, ds.x);
        float rays = 7.0 + floor(5.0 * h.y);
        float spike = pow(abs(cos(0.5 * rays * ang + TAU * h.x)), 6.0);
        float reach = r * (0.35 + 0.65 * spike) * (0.5 + 0.5 * smoothstep(0.0, 0.3, age));
        float sp = clamp((reach - dist) * pxM + 0.5, 0.0, 1.0) * (1.0 - smoothstep(0.3, 1.0, age));
        ice = max(ice, sp * 0.9);
      }
      // The melt water of the stone: a wet spot at the impact, fading over the cycle.
      float wr = 0.7 * r;
      float wet = clamp((wr - length(d)) * pxM + 0.5, 0.0, 1.0) * smoothstep(0.3, 1.0, age) * (1.0 - smoothstep(0.6 * cycleS, cycleS, tS));
      takeDrop(wet, d.x * mx + d.y * my, wr);
    }
  }

  if (backed) { dropCover = 0.0; white = 0.0; ice = 0.0; }

  // Slush at the sill: where the window ends within a hashed 15..35 mm below the pixel (down the glass).
  if (uSlush > 0.0) {
    if (haveUv) {
      float hx = floor(q.x / 0.012);
      vec4 hs = hash4(ivec2(int(hx), 0), 8u, 0u);
      float fx = fract(q.x / 0.012);
      float edge = 0.015 + 0.02 * mix(hs.x, hash4(ivec2(int(hx) + 1, 0), 8u, 0u).x, smoothstep(0.0, 1.0, fx));
      float hgt = edge * uSlush;
      if (glassEnds(vUv - uvUp * hgt, suv - scrUp * hgt, vViewZ) > 0.5) white = max(white, 0.75 * uSlush * (0.8 + 0.2 * hs.y));
    }
  }

  // Cracks.
  float crack = 0.0;
  float milk = 0.0;
  float hole = 0.0;
  // Above SHATTER_LEVEL the cracks grow: more runners and holes.
  float grow = 0.3 * clamp((uCrackLevel - ${SHATTER_LEVEL.toFixed(2)}) / ${(1 - SHATTER_LEVEL).toFixed(2)}, 0.0, 1.0);
  for (int k = 0; k < ${MAX_CRACKS}; k++) {
    if (k >= uCracks) break;
    vec4 A = uCrackA[k];
    vec4 B = uCrackB[k];
    float size = min(1.0, B.y + grow);
    vec3 d3 = P - A.xyz;
    d3 -= dot(d3, N) * N;
    vec2 d2 = vec2(dot(d3, gx), dot(d3, gy));
    float rho = length(d2);
    float R = A.w;
    uint seed = uint(B.x * 65535.0);
    // Runners: cracks running on from the impact across the glass, each at a hashed angle, wandering sideways.
    if (size > ${RUNNER_SIZE.toFixed(2)}) {
      vec4 hn = hash4(ivec2(k, 0), 9u, seed);
      int runners = 1 + int(floor(3.0 * hn.x * (size - ${RUNNER_SIZE.toFixed(2)}) / ${(1 - RUNNER_SIZE).toFixed(2)} + 0.5 * hn.y));
      for (int j = 0; j < 3; j++) {
        if (j >= runners) break;
        vec4 hj = hash4(ivec2(k, j + 1), 9u, seed);
        float th = TAU * (hj.x + float(j) / 3.0);
        vec2 u = vec2(cos(th), sin(th));
        float sAlong = dot(d2, u);
        float L = 0.3 + 0.5 * hj.y;
        if (sAlong < 0.0 || sAlong > L) continue;
        float lat = dot(d2, vec2(-u.y, u.x));
        float wander = 0.01 * sin(sAlong * 9.0 + TAU * hj.z) + 0.004 * sin(sAlong * 31.0 + TAU * hj.w);
        // Grows out of the centre (no wander at the impact) and fades over its last 30 %.
        float dLat = abs(lat - wander * smoothstep(0.0, 0.05, sAlong));
        float fade = 1.0 - smoothstep(0.7 * L, L, sAlong);
        crack = max(crack, lineAA(dLat, 1.0, pxL) * fade);
        milk = max(milk, 0.2 * lineAA(dLat, 5.0, pxL) * fade);
      }
    }
    if (rho > R) continue;
    float ang = atan(d2.x, d2.y);
    float n = 4.0 + floor(5.0 * B.x);
    // Radial cracks: the nearest of n rays (jittered angles, wiggling with the radius), each of its own length.
    float sector = (ang / TAU + 0.5) * n;
    float si = floor(sector);
    vec4 hr = hash4(ivec2(int(si), k), 6u, seed);
    float wig = 0.04 * sin(rho * 120.0 + TAU * hr.y) + 0.015 * sin(rho * 400.0 + TAU * hr.z);
    float rayAng = (si + 0.5 + 0.7 * (hr.x - 0.5) + wig - sector) * (TAU / n);
    float len = R * (0.25 + 0.75 * hr.w);
    float ray = lineAA(abs(rayAng) * rho, 1.0, pxL) * (1.0 - smoothstep(0.7 * len, len, rho));
    // Laminated glass: arcs between the rays at two radii.
    float arc = 0.0;
    if (uLaminated > 0.5) {
      for (int j = 0; j < 2; j++) {
        float rr = R * (0.22 + 0.25 * float(j) + 0.1 * hr.y);
        float on = step(0.45, fract(hr.z * 7.0 + float(j) * 0.37));
        arc = max(arc, on * lineAA(abs(rho - rr), 1.0, pxL));
      }
    }
    // The crushed centre and the stress-whitened zone about it.
    float cr = ${CRACK_CORE_M[0].toFixed(4)} + ${(CRACK_CORE_M[1] - CRACK_CORE_M[0]).toFixed(4)} * B.y;
    float core = 1.0 - smoothstep(0.6 * cr, cr, rho);
    milk = max(milk, (0.35 + 0.25 * uCrackLevel) * (1.0 - smoothstep(cr, 2.5 * cr, rho)));
    float c = max(max(ray, arc * 0.8), core);
    if (size > ${HOLE_SIZE.toFixed(2)}) {
      // A hole: a ragged disc of 0.3 R, a chipped white rim of 3 mm and 4 short rays from it.
      vec4 hh = hash4(ivec2(k, 7), 9u, seed);
      float rh = 0.3 * R * (1.0 + 0.12 * sin(5.0 * ang + TAU * hh.x) + 0.06 * sin(11.0 * ang + TAU * hh.y));
      float inside = clamp((rh - rho) * pxM + 0.5, 0.0, 1.0);
      float chip = 0.003 * (0.7 + 0.3 * sin(17.0 * ang + TAU * hh.z) * sin(7.0 * ang + TAU * hh.w));
      float rim = clamp((rh + chip - rho) * pxM + 1.0, 0.0, 1.0) * (1.0 - inside);
      // Crushed acrylic about the rim.
      milk = max(milk, 0.5 * (1.0 - smoothstep(rh + chip, rh + chip + 0.006, rho)));
      float q4 = (ang / TAU + 0.5) * 4.0 + hh.x;
      float shortAng = (fract(q4) - 0.5) * (TAU / 4.0);
      float shortLen = rh * (1.3 + 0.5 * hh.w);
      float shortRay = lineAA(abs(shortAng) * rho, 1.0, pxL) * step(rh, rho) * (1.0 - smoothstep(0.8 * shortLen, shortLen, rho));
      c = max(c * (1.0 - inside), max(rim, shortRay));
      milk *= 1.0 - inside;
      hole = max(hole, inside);
    }
    crack = max(crack, c);
  }

  // Nothing on the glass where it is broken through: no drops, film, snow or splashes.
  dropCover *= 1.0 - hole;
  rillCover *= 1.0 - hole;
  if (uWet > 0.0 && hole < 1.0 && !backed) {
    // The view through the film and the rivulets, displaced by their slope and smeared along the flow.
    vec3 b = (bend * rillCover + sheetBend) * (1.0 - hole);
    vec2 at = suv + dot(b, wx) * wetRight + dot(b, wy) * wetUp;
    float sm = dot(smear, smear);
    if (sm > 0.0) {
      vec2 st = (dot(smear, wx) * wetRight + dot(smear, wy) * wetUp) * (1.0 - hole);
      vec3 sum = vec3(0.0);
      float jit = hash4(ivec2(gl_FragCoord.xy), 18u, 0u).x - 0.5;
      for (int k = 0; k < 10; k++) sum += sceneAt(at + st * ((float(k) + 0.5 + jit * min(1.0, 0.25 * length(st * uResolution))) / 10.0 - 0.5), suv);
      col = sum / 10.0;
    } else if (rillCover > 0.0) col = sceneAt(at, suv);
    col *= 1.0 + sheetShade * (1.0 - hole);
    // The fine drops show the scene well above (most) or below them.
    if (fine > 0.0 || mist > 0.0) {
      vec3 wu = -uGravity;
      vec2 su = dot(wu, wx) * wetRight + dot(wu, wy) * wetUp;
      su /= max(length(su), 1e-6);
      // A wide view in each: three points of it, none brighter than a few times the sky, so that neither a painted line
      // nor a lamp fills a whole drop.
      float dir = fineKey < 0.7 ? 1.0 : -0.6;
      float k0 = fine > 0.0 ? fract(fineKey * 7.0) : 0.5;
      float cap = 1.5 * dot(uAmbient, vec3(0.2126, 0.7152, 0.0722)) + 2.0 * dot(scene.rgb, vec3(0.2126, 0.7152, 0.0722));
      vec3 wide = vec3(0.0);
      for (int k = 0; k < 3; k++) {
        vec3 v = sceneAt(suv + su * dir * (0.07 + 0.11 * (float(k) + k0)), suv);
        wide += v * min(1.0, cap / max(dot(v, vec3(0.2126, 0.7152, 0.0722)), 1e-9));
      }
      // The sky's share of a drop's view, and the dark ring of its edge in some.
      wide = wide / 3.0 * (dir > 0.0 ? 1.0 + 0.25 * k0 : 0.8);
      // The mist: a veil of the light of the low sky, so it hardly shows against the sky, wiped along the tracks; the
      // water left in a track darkens it a little against the ground.
      float overGround = clamp(dot(uVeil - scene.rgb, vec3(0.2126, 0.7152, 0.0722)) / max(dot(uVeil, vec3(0.2126, 0.7152, 0.0722)), 1e-9), 0.0, 1.0);
      col *= 1.0 - 0.38 * overGround * wiped * (1.0 - hole);
      col = mix(col, uVeil, ${MIST_VEIL.toFixed(2)} * clamp(mist, 0.0, 1.5) * (1.0 - wiped) * (1.0 - hole));
      // Against the sky a drop hardly shows (owner's video of a C172 landing in rain): those darker than the view
      // behind them are fainter.
      float darker = smoothstep(0.0, 0.25, 1.0 - dot(wide, vec3(0.2126, 0.7152, 0.0722)) / max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 1e-9));
      col = mix(col, wide, 0.85 * mix(1.0, 0.3, darker) * fine * (1.0 - hole));
    }
    // A rivulet is a cylinder lens: dark along one edge, lit by the sky along the other.
    float edge = rillShade * rillShade;
    col = mix(col, col * (0.9 - 0.5 * edge) + uAmbient * 0.32 * smoothstep(0.25, 0.8, -rillShade), rillCover);
  }
  if (dropCover > 0.0) {
    // The scene through the drop: from its centre outward, inverted; gathered over a patch, so that a light behind it
    // fills part of the drop instead of slipping between two pixels.
    vec3 ref = -${DROP_REFRACT.toFixed(1)} * dropOff;
    vec2 to = suv + dot(ref, wx) * wetRight + dot(ref, wy) * wetUp;
    vec2 sx = 1.6 * dropR * wetRight, sy = 1.6 * dropR * wetUp;
    vec3 through = 0.2 * (sceneAt(to, suv) + sceneAt(to + sx, suv) + sceneAt(to - sx, suv) + sceneAt(to + sy, suv) + sceneAt(to - sy, suv));
    float rr = clamp(length(dropOff) / max(dropR, 1e-5), 0.0, 1.0);
    float rim = smoothstep(0.55, 1.0, rr);
    vec3 dropCol = through * (0.9 - ${DROP_RIM.toFixed(2)} * rim);
    // Against the sky the view through a drop is sky too: a fixed darkening toward its centre shows it as a lens.
    if (isSky(sd)) dropCol *= 1.0 - ${DROP_SKY_DARK.toFixed(2)} * (1.0 - rr * rr);
    // Highlight of the sky on the drop's upper side.
    float hl = smoothstep(0.35, 0.75, rr) * (1.0 - smoothstep(0.75, 0.95, rr)) * smoothstep(0.2, 0.9, dot(normalize(dropOff + 1e-6 * gy), gy));
    dropCol += uAmbient * 0.35 * hl;
    col = mix(col, dropCol, dropCover);
  }
  // Splash crowns: thin sheets of water that scatter the sky.
  col = mix(col, col * 0.7 + uAmbient * 0.45, 0.8 * crown * (1.0 - hole));
  col = mix(col, lit * 0.8, milk);
  col = mix(col, lit * 1.1, crack * 0.85);
  col = mix(col, whiteCol, white * (1.0 - hole));
  col = mix(col, iceCol, ice * (1.0 - hole));
  gl_FragColor = vec4(col, scene.a);
}
`;

const COPY_FRAG = /* glsl */ `
varying vec2 vUv;
uniform sampler2D uScene;
void main() { gl_FragColor = texture2D(uScene, vUv); }
`;

/** A glazing mesh of the aircraft and the copy the overlay draws. */
interface GlassProxy {
  source: THREE.Mesh;
  proxy: THREE.Mesh;
  material: THREE.ShaderMaterial;
}

export class WindscreenOverlay implements SceneEffect {
  readonly name = 'windscreen';
  /** Whether the last frame drew the glass (false: it copied its input or was skipped). For tests and tools. */
  drawn = false;
  readonly water = new WindscreenWater();
  /** The precipitation at the glass this frame. */
  readonly local: LocalPrecip = emptyLocalPrecip();
  /** What the glass meets this frame (advance() fills it; one object for the overlay's life). */
  private readonly glassWeather: GlassWeather = { type: 'none', rateMmH: 0, hailMmH: 0, hailMaxMm: 0, tasMs: 0 };
  private readonly copyMat: THREE.ShaderMaterial;
  private readonly pass = new FullscreenPass();
  private readonly scene = new THREE.Scene();
  private readonly glass: GlassProxy[] = [];
  private searchedAt = -Infinity;
  private searchedRoot: THREE.Object3D | null = null;
  private readonly uniforms: Record<string, THREE.IUniform>;
  private atmosphere: Atmosphere | null = null;
  private width = 1;
  private height = 1;
  private lastSimTime = Number.NaN;
  private warm: THREE.WebGLRenderTarget | null = null;
  private readonly warmMesh: THREE.Mesh;
  private readonly warmCamera = new THREE.PerspectiveCamera();
  private readonly rootInv = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly gravity = new THREE.Vector3();
  private readonly airflow = new THREE.Vector3();
  private readonly rootToClip = new THREE.Matrix4();
  private readonly crackA = Array.from({ length: MAX_CRACKS }, () => new THREE.Vector4());
  private readonly crackB = Array.from({ length: MAX_CRACKS }, () => new THREE.Vector4());
  private readonly ambient = new THREE.Vector3();
  private readonly veil = new THREE.Vector3();
  private readonly sun = new THREE.Vector3();
  private readonly resolution = new THREE.Vector2(1, 1);
  /** Cracks placed on the glass so far (their centres are in crackA). */
  private placed = 0;
  private readonly raycaster = new THREE.Raycaster();
  private readonly tmp = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly hits: THREE.Intersection[] = [];

  constructor(c: WeatherEffectContext | null = null) {
    this.uniforms = {
      uScene: { value: null },
      uDepth: { value: null },
      uResolution: { value: this.resolution },
      uPixelAngle: { value: 1e-3 },
      uEye: { value: this.eye },
      uOrigin: { value: this.origin },
      uGravity: { value: this.gravity },
      uAirflow: { value: this.airflow },
      uRootToClip: { value: this.rootToClip },
      uAirShare: { value: 0 },
      uWet: { value: 0 },
      uRain: { value: 0 },
      uSnow: { value: 0 },
      uHailFall: { value: 0 },
      uHailAir: { value: 0 },
      uSlush: { value: 0 },
      uHailSize: { value: 0.01 },
      uTime: { value: 0 },
      uRunPhase: { value: 0 },
      uGrainPhase: { value: 0 },
      uAmbient: { value: this.ambient },
      uVeil: { value: this.veil },
      uSun: { value: this.sun },
      uCracks: { value: 0 },
      uCrackA: { value: this.crackA },
      uCrackB: { value: this.crackB },
      uCrackLevel: { value: 0 },
      uLaminated: { value: c?.ctx?.presentation?.visual?.glazing?.laminated ? 1 : 0 },
    };
    this.copyMat = passMaterial({ fragmentShader: COPY_FRAG, uniforms: { uScene: { value: null } } });
    this.scene.matrixWorldAutoUpdate = false;
    // A one-triangle stand-in for the shader warm-up when the aircraft's glazing is not built yet.
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, -2, 3, -1, -2, -1, 3, -2], 3));
    tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    this.warmMesh = new THREE.Mesh(tri, this.makeMaterial(null));
    this.warmMesh.frustumCulled = false;
  }

  setSize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.resolution.set(this.width, this.height);
  }

  /** Advances the glass's water every frame; true in the cockpit view while anything is on the glass. */
  active(ctx: SimContext): boolean {
    this.advance(ctx);
    if (!this.warm) return true;
    const on = this.wanted(ctx);
    if (!on) this.drawn = false;
    return on;
  }

  render(renderer: THREE.WebGLRenderer, input: THREE.Texture, depth: THREE.DepthTexture, output: THREE.WebGLRenderTarget, ctx: SimContext, _dt: number): void {
    const prevTarget = renderer.getRenderTarget();
    this.copyMat.uniforms.uScene.value = input;
    this.pass.render(renderer, this.copyMat, output);
    this.uniforms.uScene.value = input;
    this.uniforms.uDepth.value = depth;
    if (!this.warm) {
      // Compile the glass shader on the first frame (a triangle into a 1x1 target).
      this.warm = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      renderer.setRenderTarget(this.warm);
      renderer.render(this.warmMesh, this.warmCamera);
    }
    this.drawn = this.wanted(ctx);
    if (this.drawn) {
      this.prepare(renderer, ctx);
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget(output);
      renderer.render(this.scene, ctx.camera);
      renderer.autoClear = autoClear;
    }
    renderer.setRenderTarget(prevTarget);
  }

  dispose(): void {
    this.copyMat.dispose();
    for (const g of this.glass) g.material.dispose();
    (this.warmMesh.material as THREE.Material).dispose();
    this.warmMesh.geometry.dispose();
    this.warm?.dispose();
  }

  /** Something to draw: the cockpit view, glazing found, and water, snow, hail or cracks on it. */
  private wanted(ctx: SimContext): boolean {
    if (ctx.cameraMode !== 'cockpit') return false;
    const dmg = ctx.weatherFx?.damage;
    if (this.water.dry && !(dmg && (dmg.crackCount > 0 || dmg.windscreen > 0))) return false;
    return this.findGlass(ctx) > 0;
  }

  /** The water state, from the precipitation at the aircraft and the simulation time that passed. */
  private advance(ctx: SimContext): void {
    const t = ctx.simTime;
    const dt = Number.isFinite(this.lastSimTime) && t >= this.lastSimTime ? Math.min(0.25, t - this.lastSimTime) : 0;
    // A scenario reset restarts the clock: a dry glass.
    if (Number.isFinite(this.lastSimTime) && t < this.lastSimTime) this.water.reset();
    this.lastSimTime = t;
    const p = ctx.weatherFx?.precip ?? this.sampleAtCamera(ctx);
    const tas = ctx.state?.tas ?? 0;
    const g = this.glassWeather;
    g.type = p.type;
    g.rateMmH = p.rateMmH;
    g.hailMmH = p.hailMmH;
    g.hailMaxMm = p.hailMaxMm;
    g.tasMs = Number.isFinite(tas) ? tas : 0;
    g.glassMs = this.glassAir(ctx, g.tasMs);
    this.water.update(g, dt);
  }

  /** Air speed over the glass: in the slipstream of a single propeller ahead of it on the centre line, else the TAS. */
  private glassAir(ctx: SimContext, tas: number): number {
    const props = ctx.presentation?.visual?.props;
    const p = ctx.state?.propellers?.[0];
    if (!props || props.length !== 1 || !p || !(props[0].hub[0] > 0) || Math.abs(props[0].hub[1]) > 0.3) return tas;
    return propWashMs(tas, p.thrust, props[0].diameter, ctx.state.airDensity || 1.225);
  }

  private sampleAtCamera(ctx: SimContext): LocalPrecip {
    const c = ctx.camera?.position;
    const cells = cameraStormsAt(ctx);
    const cape = cells.length > 0 ? cameraStormsOf(ctx).field.convective(ctx.weather).capeJkg : 0;
    return localPrecipAt(ctx.weather, cells, ctx.simTime, cape, c ? -c.z : 0, c ? c.x : 0, c ? c.y : 0, this.local);
  }

  private makeMaterial(alphaMap: THREE.Texture | null): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: GLASS_VERT,
      fragmentShader: GLASS_FRAG,
      uniforms: { ...this.uniforms, uAlphaMap: { value: alphaMap ?? WHITE }, uGlassToRoot: { value: new THREE.Matrix4() } },
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      transparent: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
  }

  /** The glazing meshes under ctx.aircraftRoot (searched again once per GLASS_SEARCH_S while none is found). */
  private findGlass(ctx: SimContext): number {
    const root = ctx.aircraftRoot;
    if (!root) return 0;
    if (this.searchedRoot !== root) this.clearGlass();
    if (this.glass.length > 0) {
      // A visual replaced since (another airframe): search again. A hidden airframe (the fixed panel) draws nothing.
      let shown = 0;
      for (const g of this.glass) {
        const v = shownUnder(g.source, root);
        if (v < 0) {
          this.clearGlass();
          return 0;
        }
        g.proxy.visible = v > 0;
        shown += v;
      }
      return shown;
    }
    const now = performance.now() / 1000;
    if (now - this.searchedAt < GLASS_SEARCH_S && this.searchedRoot === root) return 0;
    this.searchedAt = now;
    this.searchedRoot = root;
    const box = new THREE.Box3();
    root.updateMatrixWorld();
    const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    root.traverse((o) => {
      if (o.name !== 'glazing' || !(o as THREE.Mesh).isMesh) return;
      const mesh = o as THREE.Mesh;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const alphaMap = (mat as THREE.MeshStandardMaterial).alphaMap ?? null;
      const material = this.makeMaterial(alphaMap);
      const proxy = new THREE.Mesh(mesh.geometry, material);
      proxy.matrixAutoUpdate = false;
      proxy.frustumCulled = false;
      this.scene.add(proxy);
      this.glass.push({ source: mesh, proxy, material });
      mesh.geometry.computeBoundingBox();
      const b = mesh.geometry.boundingBox!.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(rootInv, mesh.matrixWorld));
      box.union(b);
    });
    if (this.glass.length > 0) box.getCenter(this.origin);
    this.placed = 0;
    return this.glass.length;
  }

  private clearGlass(): void {
    for (const g of this.glass) {
      this.scene.remove(g.proxy);
      g.material.dispose();
    }
    this.glass.length = 0;
    this.placed = 0;
  }

  /** Per-frame uniforms: frames, motion, light, cracks. */
  private prepare(renderer: THREE.WebGLRenderer, ctx: SimContext): void {
    const root = ctx.aircraftRoot;
    const cam = ctx.camera;
    const u = this.uniforms;
    const w = this.water;
    this.rootInv.copy(root.matrixWorld).invert();
    this.eye.setFromMatrixPosition(cam.matrixWorld).applyMatrix4(this.rootInv);
    for (const g of this.glass) {
      g.proxy.matrixWorld.copy(g.source.matrixWorld);
      (g.material.uniforms.uGlassToRoot.value as THREE.Matrix4).multiplyMatrices(this.rootInv, g.source.matrixWorld);
    }
    // Gravity in the root frame (three world y down), the relative air from the angle of attack and sideslip
    // (FRD air velocity -(cos a cos b, sin b, sin a cos b) in the model frame x right, y up, z aft).
    this.gravity.set(0, -1, 0).transformDirection(this.rootInv);
    const s = ctx.state;
    const a = s?.alpha ?? 0, b = s?.beta ?? 0;
    this.airflow.set(-Math.sin(b), Math.sin(a) * Math.cos(b), Math.cos(a) * Math.cos(b)).normalize();
    this.rootToClip.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(root.matrixWorld);
    u.uPixelAngle.value = 2 / (cam.projectionMatrix.elements[5] * this.height);
    u.uAirShare.value = w.airShare;
    u.uWet.value = w.wetness;
    u.uRain.value = w.intensity;
    u.uSnow.value = w.snow;
    u.uHailFall.value = w.hailFallPerM2s;
    u.uHailAir.value = w.hailAirPerM2s;
    u.uSlush.value = w.slush;
    const p = ctx.weatherFx?.precip ?? this.local;
    u.uHailSize.value = Math.max(0.004, 0.0006 * Math.max(p.hailMaxMm, 5));
    u.uTime.value = w.time;
    u.uRunPhase.value = w.runPhaseM;
    u.uGrainPhase.value = w.grainPhaseM;
    this.updateLight(renderer, ctx);
    this.updateCracks(ctx.weatherFx?.damage, root);
  }

  private updateLight(renderer: THREE.WebGLRenderer, ctx: SimContext): void {
    const sky = ctx.sky;
    const atm = (this.atmosphere ??= Atmosphere.for(renderer));
    const mu0 = Math.max(0, sky.sunDir.y);
    const overhead = stormOverheadTau(ctx);
    const stormSun = overhead > 0 ? Math.exp(-overhead / Math.max(mu0, 0.1)) : 1;
    const sun = mu0 * atm.cloudSky.directGround * stormSun * 0.2;
    this.ambient.set(sky.skyColor.r * 0.7, sky.skyColor.g * 0.7, sky.skyColor.b * 0.7);
    this.veil.set(sky.hazeColor.r, sky.hazeColor.g, sky.hazeColor.b);
    this.sun.set(sky.sunColor.r * sun, sky.sunColor.g * sun, sky.sunColor.b * sun);
  }

  /** Place the cracks not yet placed (a ray from the eye along each crack's direction). */
  private updateCracks(d: HailDamageState | undefined, root: THREE.Object3D): void {
    const u = this.uniforms;
    const n = d ? d.crackCount : 0;
    if (n < this.placed) this.placed = 0;
    for (let i = this.placed; i < n; i++) {
      const c = d!.cracks[i];
      // Direction from FRD (cos el cos az, cos el sin az, -sin el) to the model frame (x right, y up, z aft).
      this.tmpDir.set(Math.cos(c.el) * Math.sin(c.az), Math.sin(c.el), -Math.cos(c.el) * Math.cos(c.az));
      const radius = 0.05 + 0.13 * c.size;
      this.crackA[i].set(this.eye.x + 0.8 * this.tmpDir.x, this.eye.y + 0.8 * this.tmpDir.y, this.eye.z + 0.8 * this.tmpDir.z, radius);
      this.tmp.copy(this.eye).applyMatrix4(root.matrixWorld);
      this.raycaster.set(this.tmp, this.tmpDir.clone().transformDirection(root.matrixWorld));
      this.hits.length = 0;
      for (const g of this.glass) g.source.raycast(this.raycaster, this.hits);
      let best = Infinity;
      for (const h of this.hits) {
        if (h.distance > 0.1 && h.distance < best) {
          best = h.distance;
          this.tmp.copy(h.point).applyMatrix4(this.rootInv);
          this.crackA[i].set(this.tmp.x, this.tmp.y, this.tmp.z, radius);
        }
      }
      this.crackB[i].set(c.seed, c.size, 0, 0);
    }
    this.placed = n;
    u.uCracks.value = n;
    u.uCrackLevel.value = d ? d.windscreen : 0;
  }
}

/** A 1x1 white texture: full coverage for the warm-up triangle. */
const WHITE = (() => {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
})();

/** 1 when `o` lies under `root` and every object from it to the root is visible, 0 when hidden, -1 when not under it. */
function shownUnder(o: THREE.Object3D, root: THREE.Object3D): number {
  let visible = 1;
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    if (!p.visible) visible = 0;
    if (p === root) return visible;
  }
  return -1;
}

/** The windscreen overlay. Always created (rain can start at any time); skipped while the glass is dry. */
export function createWindscreenOverlay(c: WeatherEffectContext): SceneEffect | null {
  return new WindscreenOverlay(c);
}
