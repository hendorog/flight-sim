// Low-resolution ray march of the cloud layer, the mid-level sheet (altostratus / altocumulus) and the cirrus
// deck.
//
// Outputs (MRT, half float):
//   0: rgb = in-scattered radiance (already hazed), a = transmittance
//   1: r = log2(1 + cloud front distance), g = log2(1 + scene distance) the ray was clipped to
// The log encoding keeps metre-to-100-km distances within half-float precision (~0.1 %).
//
// Lighting (Hillaire, "Physically based sky, atmosphere and cloud rendering in Frostbite", 2016):
//   - energy-conserving analytic integration of each step
//   - sunlight: light march toward the sun, dual-lobe Henyey-Greenstein phase, Wrenninge-style
//     multiple-scattering octaves, Schneider's "powder" darkening of low-density regions seen away
//     from the sun
//   - sky ambient from above, ground bounce from below and diffusely transmitted sunlight, each
//     attenuated by a two-stream estimate of the cloud above/below the sample
//
// The mid-level sheet and the cirrus are single intersections with a curved altitude, no march. Both are drawn
// only from below (camera under the sheet's altitude); a camera above the mid-level sheet does not see it.

import { DEPTH_GLSL } from '../../core/shaderLib';
import { BLUE_NOISE_SIZE } from './blueNoise';
import { STORM_STOP_TAU, STORM_TAU_A, STORM_TAU_B } from '../weather/stormGlsl';
import { ATMOSPHERE_GLSL, SKY_SAMPLING_GLSL } from '../sky/glsl/atmosphere';
import { AERIAL_ATLAS_GLSL } from '../post/AerialPerspectiveEffect';
import { CLOUD_MODEL_GLSL, MID_SHEET_GLSL } from './cloudModel';
import { CLOUD_SHADOW_GLSL } from './cloudShadow';

export const MARCH_FRAG = /* glsl */ `
${DEPTH_GLSL}
${CLOUD_MODEL_GLSL}
${MID_SHEET_GLSL}
${CLOUD_SHADOW_GLSL}
${AERIAL_ATLAS_GLSL}
#ifdef CLOUDS_ATMOSPHERE
${ATMOSPHERE_GLSL}
${SKY_SAMPLING_GLSL}
#endif

in vec2 vUv;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outAux;

uniform sampler2D uDepth;
uniform sampler2D uScene;       // the frame so far (after the aerial perspective): the background
uniform vec2 uFullSize;
uniform vec2 uLowSize;
uniform mat4 uInvProj;
uniform mat4 uCamWorld;
uniform vec3 uCamPos;

uniform sampler2D uBlueNoise;
uniform float uJitter;          // per-frame golden-ratio offset added to the blue noise
uniform vec2 uPixelJitter;      // per-frame sub-pixel ray offset (Halton 2,3), low-res pixels
uniform float uPixelAngle;      // angular size of a low-res pixel, rad

uniform vec3 uLightDir;
uniform vec3 uLightColor;       // key light (sun or moon) at the camera
uniform float uSunByAltitude;   // 1: the key light is the sun; evaluate it at each sample's altitude
uniform vec3 uSkyColor;
uniform vec3 uGroundRadiance;
uniform vec3 uHazeColor;
uniform vec2 uHaze;             // sea-level extinction 1/m, scale height m
uniform float uAerialOn;        // 1: haze from the shared aerial-perspective volume (Atmosphere.aerial), 0: exponential haze
uniform float uDeckHaze;        // 0..1: a closed deck the haze below it treats like the terrain (CloudsEffect deckHaze)

uniform int uMaxSteps;
uniform int uLightSteps;
uniform int uLightDetailSteps;  // light-march steps (from the first) that include the detail erosion
uniform float uMinStep;
uniform float uCoarseShare;     // share of the step budget for the coarse step plan
uniform float uNearClip;        // no cloud nearer than this, m (the cabin, from the cockpit view)
uniform float uMaxDist;
uniform float uDetailDist;      // beyond this distance detail erosion fades out (60 degree field of view)
uniform float uDetailScale;     // 1 / (angular size of a low-res pixel at a 60 degree field of view)

uniform sampler2D uStormAux;    // the storm cells drawn before the clouds (render/weather StormCellEffect): r = log2(1 + front distance),
                                // b, a = log2(1 + the distance at which their optical depth reaches STORM_TAU_A, STORM_TAU_B)
uniform sampler2D uStormTrans;  // a = the storm cells' transmittance along the ray
uniform float uStormOn;         // 1: the storm layer marched this frame

uniform vec2 uCirrus;           // cirrus cover 0..1, altitude m
uniform vec2 uCirrusOffset;    // drift in the deck frame (x along the wind)
uniform vec2 uCirrusAxis;      // upper-wind unit vector (world x, z)

// Mid-level sheet texture scales (unconfirmed tuning values). Patches: the weather map's coverage channels at
// the cirrus period (30 km), offset so they do not line up with the low layer's cells. Altostratus thickness
// varies over AS_PERIOD, altocumulus elements are the cells of a horizontal slice of the shape volume at
// AC_PERIOD (elements ~100-300 m across). Both periods divide the 30 km drift wrap of uMidOffset.
const float MID_TEXEL = ${(30_000 / 1024).toFixed(3)};   // m per weather-map texel at the cirrus period
const float AS_FREQ = ${(1 / 7_500).toExponential(6)};
const float AS_TEXEL = ${(7_500 / 128).toFixed(3)};
const float AC_FREQ = ${(1 / 750).toExponential(6)};
const float AC_TEXEL = ${(750 / 128).toFixed(3)};

// Diffusely transmitted sunlight reaching a sample through optical depth tau toward the light. The two-stream
// slab result (diffuseTransmission, g = 0.85) overestimates it for a finite cloud: in a cumulus the diffusing
// light also leaks out through the sides (Davis & Marshak 2010 "3D radiative transfer in cloudy atmospheres":
// the shadowed flank of an isolated cloud is several times darker than a slab of the same optical depth).
// An effective asymmetry of 0.6 gives the shaded flanks their 5-8x contrast against the sunlit side.

float hg(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

// Strong forward lobe (silver lining when looking toward the sun) plus a weak back lobe.
float cloudPhase(float c, float k) {
  return mix(hg(c, 0.8 * k), hg(c, -0.25 * k), 0.35);
}

// Interval of t over which the ray is below altitude H on the curved earth:
// alt(t) = camY + dy t + k t^2, with k = horizontal length^2 / 2R. Returns (1, 0) when empty.
vec2 belowInterval(float H, float camY, float dy, float k) {
  float c = camY - H;
  if (k < 1e-14) {
    if (abs(dy) < 1e-9) return c < 0.0 ? vec2(-1e9, 1e9) : vec2(1.0, 0.0);
    float r = -c / dy;
    return dy > 0.0 ? vec2(-1e9, r) : vec2(r, 1e9);
  }
  float disc = dy * dy - 4.0 * k * c;
  if (disc < 0.0) return vec2(1.0, 0.0);
  float s = sqrt(disc);
  float q = -0.5 * (dy + (dy >= 0.0 ? s : -s));
  q = abs(q) < 1e-12 ? 1e-12 : q;
  float r1 = q / k, r2 = c / q;
  return vec2(min(r1, r2), max(r1, r2));
}

// Optical depth of the altitude-dependent haze between the camera and a point dist away along the ray.
float hazeDepth(float dist, float y0, float y1) {
  float H = uHaze.y;
  float dh = y1 - y0;
  float avg = abs(dh) < 1.0 ? exp(-y0 / H) : H * (exp(-y0 / H) - exp(-y1 / H)) / dh;
  return uHaze.x * dist * avg;
}

// Haze between the camera and a point dist along the ray at altitude yEnd: rgb = in-scattered radiance,
// a = transmittance. Uses the same atmosphere integration as the terrain's aerial perspective when available.
//
// Behind opaque haze an object must look exactly like the sky (or fogged terrain) around it, or clouds hidden
// by fog still show as silhouettes. The aerial volume's slices are coarse near the camera and, below a cloud
// layer, the sky dome and the aerial perspective light the air differently from the volume; so as the haze in
// front of a cloud closes up, its in-scattering blends from the volume's value toward what the frame shows
// behind the cloud, times the haze opacity: (1 - T)^2 keeps the volume (and its accurate sunset colours) for
// clear-air distant clouds and gives the background in fog.
//
// Below the 5 % contrast threshold (the visibility distance) the remaining transmittance fades to zero, so a
// cloud deep in fog leaves no trace at all (it otherwise kept ~3 % of its radiance, visible as faint shapes).
//
// Under a closed deck (uDeckHaze) no sky shows around the clouds, and the frame behind them is the clear-sky dome
// (its sunlit horizon, and in the cockpit the windshield drawn over it): blending toward it turned the haze in front
// of the deck's far underside orange-brown in rain, where the haze closes up within a few km. There the haze is the
// volume's own, the value the terrain at the same distance takes.
float fogCut(float Th) { return Th * smoothstep(0.004, 0.05, Th); }
vec4 hazeAlong(vec2 uv, float dist, float yEnd, vec3 behind) {
  if (uAerialOn > 0.5) {
    vec4 ap = aerialPerspective(uv, dist);
    float Th = fogCut(ap.a);
    float o = 1.0 - Th;
    return vec4(mix(ap.rgb, behind * o, o * o * (1.0 - uDeckHaze)), Th);
  }
  float Th = fogCut(exp(-hazeDepth(dist, uCamPos.y, yEnd)));
  return vec4(uHazeColor * (1.0 - Th), Th);
}

// Direct sunlight at an altitude (m): the atmosphere's transmittance and the planet's shadow there, so the
// cloud tops stay lit, reddened, after the sun has set at the camera (and bases darken first).
#ifdef CLOUDS_ATMOSPHERE
uniform vec3 uSunE;
vec3 sunAt(float altM) {
  float r = uRb + max(altM, 1.0) * 0.001;
  return uSunE * transmittanceToTop(r, uLightDir.y) * planetShadow(r, uLightDir.y);
}
#endif

// Radiance of the background behind the clouds toward dir: the frame's own sky (or distant terrain) as the
// sky dome and the aerial perspective drew it, capped by the clear-sky dome so the sun disc does not shine
// through a fogged-out cloud.
vec3 behindRadiance(vec3 dir, vec2 uv) {
#ifdef CLOUDS_ATMOSPHERE
  vec3 dome = skyViewRadiance(dir).rgb;
  return min(textureLod(uScene, uv, 0.0).rgb, dome * 1.5);
#else
  return vec3(0.0);
#endif
}

// Multiple-scattering octaves: weight and extinction multiplier (the phase flattens by half per octave).
const float MS1_W = 0.45, MS1_K = 0.4;
const float MS2_W = 0.2, MS2_K = 0.1;
// MS_ISO: the high orders of scattering, falling off as 1 / (1 + K tau). They diffuse with the transport optical
// depth tau (1 - g), so a sunlit face is lit from tens of metres deep and reflects ~E / 4 like a white Lambertian
// surface, brighter than the white wing. The slab value K = 0.75 (1 - g) = 0.11 (g = 0.85) flattens the
// lobes' self-shading; K = 0.5 with a larger weight keeps their relief. (The earlier 0.2 / (1 + 0.9 tau) left the
// lit sides grey.)
const float MS_ISO = 0.3, MS_ISO_K = 0.5;
// The slab value 0.75 (1 - g), g = 0.85, used for the stratiform cloud types (deckType below).
const float MS_ISO_K_SLAB = 0.11;
// Deep inside a finite cloud the diffusing light leaks out through the sides instead of reaching the far side
// (Davis & Marshak 2010): an exponential cut-off on top of the slab falloff, which keeps the shaded flanks of
// an isolated cumulus several times darker than its sunlit side.
const float MS_LEAK = 0.04;
// Sky and ground-bounce light reaching a sample through the cloud around it, relative to the incident radiance
// (multiple scattering evens it out over directions; slightly below 1 for the light lost out of the sides).
const float AMBIENT_SKY = 0.85;
const float AMBIENT_GROUND = 0.35;

// The view march stops once the transmittance falls below this: what lies behind adds under 2 % (and is
// mostly hidden by the remap to full opacity below).
const float T_STOP = 0.02;

// Fine steps (near cloud surfaces) relative to the coarse step.
const float FINE_FRACTION = 0.65;
// First step into a located cloud surface, m: about one optical depth of a dense core.
const float SKIN_STEP = 10.0;

// Number of steps ds = max(uMinStep, g t) needs to cover [t0, t1]: constant steps near the camera (so
// flying through cloud stays smooth), geometric further out.
float stepCount(float t0, float t1, float g) {
  float tg = clamp(uMinStep / g, t0, t1);
  return (tg - t0) / uMinStep + log(t1 / tg) / log(1.0 + g);
}

// Smallest growth rate that covers [t0, t1] within the step budget. Solved continuously (bisection in
// log g) so neighbouring pixels never jump between discrete step patterns.
float stepGrowth(float t0, float t1, float budget) {
  float lo = log(0.003), hi = log(0.4);
  if (stepCount(t0, t1, exp(lo)) <= budget) return exp(lo);
  for (int i = 0; i < 10; i++) {
    float mid = 0.5 * (lo + hi);
    if (stepCount(t0, t1, exp(mid)) > budget) lo = mid; else hi = mid;
  }
  return exp(hi);
}

vec3 rayDirView(vec2 uv) {
  vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  return normalize(v.xyz / v.w);
}

// Scene distance of a low-res pixel: the farthest of four full-res taps across its footprint, so thin
// foreground edges never hide the clouds behind them (the composite pass handles the foreground side).
float sceneDistance(vec3 dirView) {
  vec2 scale = uFullSize / uLowSize;
  vec2 base = floor(vUv * uLowSize) * scale;
  float d = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(float(i & 1), float(i >> 1)) * 0.5 + 0.25;
    ivec2 px = ivec2(min(base + o * scale, uFullSize - 1.0));
    d = max(d, texelFetch(uDepth, px, 0).r);
  }
  return isSky(d) ? 1e7 : viewZFromDepth(d) / max(-dirView.z, 1e-4);
}

// The storm layer at this pixel (main): its front, the distances where its optical depth reaches STORM_TAU_A and
// STORM_TAU_B (1e8 where it does not), and its total optical depth.
float gStormFront = 1e8, gStormA = 1e8, gStormB = 1e8, gStormTau = 0.0;

// The storm's optical depth in front of distance t: the line through (gStormA, STORM_TAU_A) and (gStormB,
// STORM_TAU_B), or, when the depth never reaches STORM_TAU_B, a ramp from gStormA to the total at twice the front's
// distance beyond it; at most the total, 0 before the line reaches 0.
float stormTauAt(float t) {
  if (gStormA >= 1e7) return 0.0;
  float tau;
  if (gStormB < 1e7) tau = ${STORM_TAU_A.toFixed(2)} + (${STORM_TAU_B.toFixed(2)} - ${STORM_TAU_A.toFixed(2)}) * (t - gStormA) / max(gStormB - gStormA, 1.0);
  else tau = ${STORM_TAU_A.toFixed(2)} + (gStormTau - ${STORM_TAU_A.toFixed(2)}) * clamp((t - gStormA) / max(2.0 * (gStormFront - gStormA), 1.0), 0.0, 1.0);
  return clamp(tau, 0.0, gStormTau);
}

void main() {
  // The ray is jittered across the pixel footprint every frame, so the temporal filter integrates the
  // whole footprint: without it, distant clouds and cirrus alias into scanlines at grazing angles.
  vec2 rayUv = vUv + uPixelJitter / uLowSize;
  vec3 dv = rayDirView(rayUv);
  vec3 dir = normalize(mat3(uCamWorld) * dv);
  float sceneDist = sceneDistance(dv);
  float tEnd = min(sceneDist, uMaxDist);
  // The storm cells, drawn into the frame before the clouds: the cumulus behind storm cloud or rain is dimmed by the
  // storm's optical depth in front of it (stormTauAt, applied once to the result at its front), and the ray ends
  // where that depth reaches STORM_STOP_TAU. The cumulus in front of a cell covers it. The mid-level sheet and the
  // cirrus stop there too.
  float stopDist = sceneDist;
  if (uStormOn > 0.5) {
    vec4 sa = textureLod(uStormAux, rayUv, 0.0);
    gStormFront = exp2(sa.r) - 1.0;
    gStormA = exp2(sa.b) - 1.0;
    gStormB = exp2(sa.a) - 1.0;
    gStormTau = -log(max(textureLod(uStormTrans, rayUv, 0.0).a, 1e-4));
    if (gStormTau > ${STORM_STOP_TAU.toFixed(2)} && gStormB < 1e7)
      stopDist = min(sceneDist, gStormA + (${STORM_STOP_TAU.toFixed(2)} - ${STORM_TAU_A.toFixed(2)}) / (${STORM_TAU_B.toFixed(2)} - ${STORM_TAU_A.toFixed(2)}) * max(gStormB - gStormA, 1.0));
    tEnd = min(tEnd, stopDist);
  }

  float camY = uCamPos.y;
  float k = dot(dir.xz, dir.xz) * uInvTwoR;
  vec2 top = belowInterval(uLayer.y, camY, dir.y, k);
  vec2 bot = belowInterval(uLayer.x, camY, dir.y, k);
  // Layer = (below top) minus (below base): up to two segments, before and after the dip below the base.
  vec2 seg0, seg1;
  if (bot.x > bot.y) { seg0 = top; seg1 = vec2(1.0, 0.0); }
  else { seg0 = vec2(top.x, min(top.y, bot.x)); seg1 = vec2(max(top.x, bot.y), top.y); }
  seg0 = vec2(max(seg0.x, uNearClip), min(seg0.y, tEnd));
  seg1 = vec2(max(seg1.x, uNearClip), min(seg1.y, tEnd));
  if (uLayer.w <= 0.0 && uFrontA.w < 0.5) { seg0 = vec2(1.0, 0.0); seg1 = seg0; }   // cirrus only

  float noise = fract(texelFetch(uBlueNoise, ivec2(gl_FragCoord.xy) & ${BLUE_NOISE_SIZE - 1}, 0).r + uJitter);
  float cosTheta = dot(dir, uLightDir);
  float phase0 = cloudPhase(cosTheta, 1.0);
  float phase1 = cloudPhase(cosTheta, 0.5);
  float phase2 = cloudPhase(cosTheta, 0.25);
  // Powder darkening is a back-scatter effect: fade it out when looking toward the light (Schneider 2017).
  float powderAmount = 0.35 * clamp(0.6 - 0.6 * cosTheta, 0.0, 1.0);
  // A closed deck is a horizontally extended slab: the diffusing light cannot leak out of its sides (no
  // MS_LEAK), so its underside is evenly lit by the sunlight diffusing through it (an overcast's grey) instead
  // of dark between bright thin spots.
  float deck = deckness();
  float msLeak = MS_LEAK * (1.0 - deck);
  // A stratiform cloud type (stratus, stratocumulus, nimbostratus: CLOUD_TYPE_PROFILES deckOverride x deckWeight;
  // 0 for 'auto', cumulus and towering). Such a deck is lit from above through its whole depth, which is several
  // times the reach of the light march (with a high sun ~240 m on medium, ~1 km on high): see below.
  float deckType = uCloudType.x * uCloudType.y;

  // Light-march step growth: six steps from 16 m cover ~1 km toward a high sun; toward a low sun the path out
  // of a cloud runs sideways through it (km), so the steps stretch to cover ~3.5 km, or the bases and far
  // sides of clouds glow at sunset.
  float lightGrowth = mix(2.7, 2.0, smoothstep(0.1, 0.5, uLightDir.y));
  vec3 lightBase = uLightColor, lightTop = uLightColor;
#ifdef CLOUDS_ATMOSPHERE
  if (uSunByAltitude > 0.5) { lightBase = sunAt(uLayer.x); lightTop = sunAt(uLayer.y); }
#endif

  // Sky light on the clouds: the clear-sky dome's own upper-hemisphere mean (cosine weighted) from the sky-view
  // LUT. ctx.sky.skyColor already has the clouds blended in (their lit sides dominate it at sunset), so lighting
  // the clouds with it would light them with themselves: orange bases under a low sun.
  vec3 skyAmb = uSkyColor;
#ifdef CLOUDS_ATMOSPHERE
  skyAmb = 0.4 * skyViewRadiance(vec3(0.0, 1.0, 0.0)).rgb;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * (PI / 3.0);
    skyAmb += 0.1 * skyViewRadiance(normalize(vec3(cos(a), 0.45, sin(a)))).rgb;
  }
#endif
  // The sky light and sunlight above the mid-level sheet (the sheet itself is lit by these).
  vec3 skyAmbTop = skyAmb;
  // A mid-level sheet above the layer: the layer's sunlight is the beam the sheet lets through, and the sunlight
  // it scatters joins the sky light (spread over the upper hemisphere, as the sheet's diffuse transmission).
  if (uMid.x > 0.0 && uMid.y > uLayer.y) {
    float mu0 = max(uLightDir.y, 0.0);
    vec2 tm = midTransmission(mu0);
    vec2 ts = midTransmission(2.0 / 3.0);
    skyAmb = skyAmb * ts.y + lightTop * (mu0 / PI) * max(tm.y - tm.x, 0.0);
    lightBase *= tm.x;
    lightTop *= tm.x;
  }
  vec3 L = vec3(0.0);
  float T = 1.0;
  float frontSum = 0.0, frontW = 0.0;
  int steps = 0;

  for (int s = 0; s < 2; s++) {
    vec2 seg = s == 0 ? seg0 : seg1;
    if (seg.y <= seg.x || T < T_STOP) continue;
    float t = seg.x;
    // The step plan leaves headroom for fine steps, surface bisection and the skin ramp (uCoarseShare of the
    // budget; since the surfaces are located by bisection, the coarse steps can be long).
    float growth = stepGrowth(seg.x, seg.y, float(uMaxSteps - steps) * uCoarseShare);
    // The march grid is offset by a jittered fraction of a step. That first stretch is integrated too, by one
    // sample at the segment's start: skipped, a ray that starts inside cloud (the camera in it, or a surface
    // just behind the entry point) lost a random 0-25 m of fog, which showed as a sandstorm when flying through
    // cloud and as white specks on a cockpit panel a metre away.
    float firstDs = max(uMinStep, t * growth) * noise;
    bool first = true;
    // Coarse steps through empty space, fine steps (a fraction of the coarse one) once the ray has met
    // cloud, back to coarse after a run of empty samples (Schneider 2015).
    //
    // Where the ray enters a cloud (a sample turns optically significant after one that was not), the
    // surface is located by bisection between the two samples (to about the first skin step) and the march restarts
    // there with a skin ramp: steps of 1/8, 1/4, 1/2 of the fine step, then full steps (only as many halvings
    // as bring the first step down to ~SKIN_STEP, about one optical depth of a dense core). A fine step at a few
    // km is 50-100 m, five to ten optical depths of cumulus: without this the first sample inside lands at a
    // depth set by the step grid, and its light march (bright at the sunlit skin, dark 50 m in) turns that
    // grid into bands. The grid starts on the (flat) base plane, so every ray samples the same altitude
    // levels and the bands are horizontal streaks across bases and flanks that no jitter or temporal filter
    // removes. With the surface located, the lit skin is integrated in a few short steps whatever the grid.
    bool fine = false;
    int emptyRun = 0;
    int skin = 3;            // samples since the surface was located: steps of 1/8, 1/4, 1/2, then 1
    int skinLevels = 0;      // halvings of the first skin step
    bool armed = true;       // an entry into cloud may be refined (re-armed on leaving cloud)
    bool wasSig = false;     // the previous sample was optically significant
    float tPrev = t;         // the previous sample and the integration state before it
    vec4 prevA = vec4(L, T);
    vec2 prevF = vec2(frontSum, frontW);
    int replanAt = steps + (uMaxSteps - steps) * 3 / 4;
    for (; steps < uMaxSteps && t < seg.y && T > T_STOP; steps++) {
      // The plan may take the whole budget (uCoarseShare 1), leaving fine steps and bisections no headroom: a
      // ray that has used three quarters of it stretches the rest to still reach the end of the layer, rather
      // than stopping short of the distant clouds.
      if (steps == replanAt) growth = max(growth, stepGrowth(t, seg.y, float(uMaxSteps - steps) * 0.8));
      // Within a few hundred metres the steps shrink to 30 % of the minimum (8 m on high): a cloud that close
      // shows its 10-40 m turrets and wisps, which 25 m steps sample at random (the jitter) into grain, and a
      // nearby cloud fills much of the view, where the temporal filter can keep little history (parallax).
      float coarse = max(uMinStep * mix(0.3, 1.0, smoothstep(30.0, 400.0, t)), t * growth);
      // Fine steps matter only until the ray has entered the cloud (where the surface is located and the
      // lit skin is sampled); once most of the light is absorbed coarse steps do.
      float ds = min(first ? firstDs : (fine && T > 0.55 ? coarse * FINE_FRACTION : coarse) * exp2(-float(max(skinLevels - skin, 0))), seg.y - t);
      float tHere = t;
      vec4 hereA = vec4(L, T);
      vec2 hereF = vec2(frontSum, frontW);
      vec3 p = uCamPos + dir * t;
      vec2 horiz = p.xz - uCamPos.xz;
      p.y -= dot(horiz, horiz) * uInvTwoR;        // curved-earth altitude
      float h = (p.y - uLayer.x) * uLayer.z;
      float footprint = t * uPixelAngle;
      float wlod = max(0.0, log2(footprint / WEATHER_TEXEL));
      vec3 wt = cloudWeather(p, wlod);
      // Where the weather map and height profile rule out cloud, coarse mode skips ahead without touching
      // the 3D noise. In fine mode keep stepping finely (it ends after a run of empty samples): skipping
      // there would bounce the ray back and forth across every cloud top.
      bool possible = wt.x * heightProfile(h, wt) >= 0.01;
      if (!possible && !fine) {
        t += first ? ds : coarse * 1.5;
        first = false;
        tPrev = tHere; prevA = hereA; prevF = hereF;
        wasSig = false; armed = true;
        continue;
      }

      // Pixel-footprint mip levels, capped so distant clouds keep their billows instead of blurring into
      // the smooth coverage shape (the temporal filter absorbs the extra aliasing).
      float lod = clamp(log2(footprint / SHAPE_TEXEL), 0.0, 2.0);
      float dlod = clamp(log2(footprint / DETAIL_TEXEL), 0.0, 3.0);
      // Detail erosion fades out by pixel footprint (uDetailDist is the distance at which it ends for the
      // reference 60 degree field of view), so a zoomed-in view keeps it on distant clouds.
      float detail = 1.0 - smoothstep(uDetailDist * 0.6, uDetailDist, footprint * uDetailScale);
      // A finer erosion octave (10-40 m turrets and wisps) while the pixel footprint is small enough to
      // resolve it (clouds within a few km at a 60 degree field of view, further when zoomed).
      // Behind the first optical depth or so of cloud (T < ~0.3) the finest structure no longer shows: the fine
      // octave, the domain swirl and the detailed light samples are dropped there (a large saving in cost).
      float visible = smoothstep(0.12, 0.35, T);
      float fineW = (1.0 - smoothstep(3.0, 10.0, footprint)) * visible;
      float warpW = (1.0 - smoothstep(20.0, 40.0, footprint)) * visible;
      float dens = 0.0, core = 0.0;
      // The finest erosion octave (2-10 m) for clouds within a few hundred metres.
      gMicroWeight = (1.0 - smoothstep(0.6, 2.0, footprint)) * visible;
      gMicroLod = max(0.0, log2(footprint / MICRO_TEXEL));
      gEdgeMin = footprint * 0.0125;   // ~2.5 low-res pixels (the margin rises by ~1 per 200 m)
      if (possible) { dens = cloudDensity(p, h, wt, lod, dlod, detail, fineW, warpW); core = gCoreDensity; }
      gMicroWeight = 0.0;
      gEdgeMin = 0.0;
      // Only optically significant samples switch to fine steps: faint wisps integrate accurately enough
      // at coarse steps and would otherwise keep fine mode (and its cost) on across clear sky.
      // (On the density without the faint fringe around every cloud, which coarse steps integrate well enough.)
      float sigThreshold = 0.1 / (uExtinction * coarse);
      bool significant = core > sigThreshold;
      // (Not on the first sample: there is no earlier one to bisect from, the ray starts inside the cloud.)
      if (significant && !wasSig && armed && !first) {
        // Locate the surface between the previous sample and this one, then restart from just outside it
        // with the integration state from before the previous sample (which was not significant).
        float lo = tPrev, hi = t;
        skinLevels = int(clamp(round(log2(coarse * FINE_FRACTION / SKIN_STEP)), 0.0, 3.0));
        // Bisect to about one skin step (the first step after the restart is that long anyway).
        for (int b = 0; b < max(skinLevels, 1); b++) {
          float tm = 0.5 * (lo + hi);
          vec3 pm = uCamPos + dir * tm;
          vec2 hm2 = pm.xz - uCamPos.xz;
          pm.y -= dot(hm2, hm2) * uInvTwoR;
          float hm = (pm.y - uLayer.x) * uLayer.z;
          vec3 wm = cloudWeather(pm, wlod);
          gCoreDensity = 0.0;
          gEdgeMin = footprint * 0.0125;
          if (wm.x * heightProfile(hm, wm) >= 0.01) cloudDensity(pm, hm, wm, lod, dlod, detail, 0.0, warpW);
          gEdgeMin = 0.0;
          if (gCoreDensity > sigThreshold) hi = tm; else lo = tm;
        }
        // Restart at the first significant point: [lo, hi] is a short stretch of near-zero optical depth.
        L = prevA.rgb; T = prevA.a; frontSum = prevF.x; frontW = prevF.y;
        t = hi;
        tPrev = lo; prevA = vec4(L, T); prevF = vec2(frontSum, frontW);
        fine = true; emptyRun = 0; skin = 0; armed = false; wasSig = false;
        continue;
      }
      // Re-armed after two non-significant samples in a row (a real gap between lobes or clouds, not the
      // flicker of a noisy edge, which would restart the march over and over), while the surface behind the
      // gap can still show (T > 0.3).
      if (emptyRun >= 1 && !significant && T > 0.3) armed = true;
      wasSig = significant;
      emptyRun = significant ? 0 : emptyRun + 1;
      if (emptyRun > 6) fine = false;
      skin++;
      if (dens > 0.0) {
        float extLocal = uExtinction * gLocalExtScale;
        float sigmaT = dens * extLocal;
        // Light march toward the light: six steps doubling in length from 16 m cover ~1 km. The first
        // uLightDetailSteps (up to ~110 m) include the detail erosion, so neighbouring billows and lobes shade
        // each other (the rounded, self-shadowed cauliflower relief and creases of a real cumulus), the rest
        // the coarse shape.
        float tauL = 0.0;
        // Close up (pixel footprint under a few metres) the first step shrinks to 6 m so small turrets shade
        // each other crisply, and the growth rises to keep the reach.
        float lds = mix(6.0, 16.0, smoothstep(0.7, 3.0, footprint));
        float lg = lightGrowth * pow(16.0 / lds, 0.2);
        float lt = 0.0;
        vec3 lwt = wt;
        // Once the view ray is mostly absorbed the sample contributes little: the long, far steps (which
        // matter only for a low sun) are dropped there.
        // The faint fringe (no core density) contributes little: a short, coarse light march does for it.
        int lightSteps = T > 0.45 && core > 0.0 ? uLightSteps : min(uLightSteps, 4);
        // The lobes' shading of each other (detail in the light march) shows only where the lobes are resolved:
        // nearby clouds (pixel footprint under ~15 m); further out one detailed step is enough.
        int detailSteps = footprint < 15.0 && T > 0.45 ? uLightDetailSteps : min(uLightDetailSteps, core > 0.0 ? 1 : 0);
        for (int j = 0; j < 6; j++) {
          if (j >= lightSteps) break;
          vec3 lp = p + uLightDir * (lt + lds * 0.5);
          float lh = (lp.y - uLayer.x) * uLayer.z;
          // Beyond the first steps the light ray leaves the sample's cell: look the coverage up again, or a
          // small cumulus would shade itself as if it were part of a deck (and its sunlit side stay grey).
          // One (blurred) lookup serves the far steps. It must use the same height-warped outline as the view
          // samples (cloudWeather(vec3)): an unwarped lookup shades a sample from a phantom copy of its cloud
          // displaced by up to ~350 m, which cut sharp, flat shadow 'shelves' across nearby clouds.
          if (j == 3) { vec3 lq = lp + uLightDir * (lds * 0.75); lwt = cloudWeather(lq, 2.5); }
          float ld = j < detailSteps && detail > 0.0 && visible > 0.0 ? cloudDensity(lp, lh, lwt, lod, dlod + 0.5 * float(j + 1), detail, 0.0, 0.0)
                                           : cloudShape(lp, lh, lwt, lod + float(j) * 0.5);
          tauL += ld * lds;
          lt += lds;
          lds *= lg;
        }
        tauL *= extLocal;
        // Sky light arrives through the cloud above the sample, ground bounce through the cloud below. The
        // column above reaches this cloud's own top (lower toward its edges), so the bases darken under the
        // thick cores and stay lighter under thin parts (mottled bases), and the lit tops get the full sky.
        float colAbove = max(uLayer.x + (wt.z + wt.y) / uLayer.z - p.y, 0.0);
        // A stratiform deck: the path to the light runs through the rest of the column above the light march's
        // reach (lt), at the mean density the march found. Without it a 2 km nimbostratus base was lit through
        // ~240 m of cloud on medium and showed bright white-cream instead of grey.
        float localDeckType = uFrontA.w > 0.5 ? max(deckType, gLocalDeck) : deckType;
        if (localDeckType > 0.0) {
          float colLight = colAbove / max(uLightDir.y, 0.05);
          if (colLight > lt && lt > 0.0) tauL = mix(tauL, tauL * colLight / lt, localDeckType);
        }
        float hr = relHeight(h, wt);
        // Sunlight: single scattering plus two multiple-scattering octaves (Wrenninge 2013 / Hillaire 2016:
        // each octave sees a fraction of the extinction and a flatter phase), which carry light into the
        // shaded side without flattening the lit/shaded contrast, and the powder term: a sample just inside a
        // lit surface has had little cloud in front of it to scatter light toward the viewer, so creases and
        // the rims of billows facing away from the sun read darker (Schneider 2015), faded out toward the sun.
        float powder = 1.0 - exp(-tauL * 2.0 - sigmaT * 12.0);
        vec3 sunL = mix(lightBase, lightTop, clamp(h, 0.0, 1.0));
        // The storm cells (cloudModel.ts stormSunTau): their core columns and anvils take the direct beam, and the
        // cloud overhead turns sky light and sunlight into the diffuse light it lets through (the two-stream slab of
        // the mid-level sheet, midTransmission).
        vec3 skyS = skyAmb;
        if (uStormClearCount > 0 && uLightDir.y > 0.0) {
          float over = stormSunTau(p, vec3(0.0, 1.0, 0.0));
          float mu0 = uLightDir.y;
          float tSky = min(1.0, 4.0 / (4.0 + 0.45 * over));
          float tSun = min(1.0, (2.0 + 3.0 * mu0) / (4.0 + 0.45 * over));
          skyS = skyAmb * tSky + lightTop * (mu0 / PI) * max(tSun - exp(-over / max(mu0, 0.05)), 0.0);
          sunL *= exp(-stormSunTau(p, uLightDir));
        }
        // MS_ISO: the high orders of scattering, which make a thick cloud a near-Lambertian reflector (albedo
        // ~0.8: the sunlit side shines at ~E / 4 whatever the view), falling off with the optical depth toward
        // the sun as diffusion does (two-stream).
        vec3 sun = sunL * (exp(-tauL) * phase0 + MS1_W * exp(-tauL * MS1_K) * phase1 + MS2_W * exp(-tauL * MS2_K) * phase2
                           + MS_ISO * exp(-msLeak * tauL) / (1.0 + mix(MS_ISO_K, MS_ISO_K_SLAB, deckType) * tauL))
                 * mix(1.0, powder, powderAmount);
        // A low sun grazes the flat base: the underside presents almost no area to the beam, which reaches it
        // only through kilometres of cloud or by diffusion from the sunlit flank. The ray-marched base is a
        // soft layer that the shadow ray crosses too easily, so away from the sunlit skin (tauL > ~1) the
        // base's share of sunlight is cut as the sun gets low, or the underside glows as brightly as the
        // flanks at sunset. With a high sun the light march already darkens it.
        float grazing = (1.0 - smoothstep(0.05, 0.5, hr)) * (1.0 - smoothstep(0.08, 0.4, uLightDir.y)) * smoothstep(0.4, 0.9, wt.x) * smoothstep(0.0, 1.0, tauL);
        sun *= 1.0 - 0.85 * grazing;
        // The local density sets part of the column's optical depth: denser patches of the base (under the
        // turrets) are darker, the wispy ones between them lighter, which mottles the base.
        float up = diffuseTransmission(mix(uExtinction * 0.5, sigmaT, 0.6) * colAbove);
        float down = diffuseTransmission(uExtinction * 0.6 * max(p.y - uLayer.x, 0.0));
        // A stratiform deck drops the 4 % floor of the sky light at the base, as a closed deck drops MS_LEAK.
        vec3 ambient = AMBIENT_SKY * skyS * mix(up, 1.0, (0.04 + 0.26 * hr) * (1.0 - deckType)) + AMBIENT_GROUND * uGroundRadiance * down;
        // The base is lit by light diffusing down through the cloud above it, whose optical thickness varies
        // from turret to turret: real bases are mottled, darker under the dense cores and lighter under thin
        // parts. The coarse light march is too smooth to show it, so the lower part of each cloud takes a
        // soft ~60-250 m modulation from the detail noise (within ~10 km, where a base can be seen at all).
        // Gentle (-28 % to +12 %): a base seen at a grazing angle squeezes the pockets into thin horizontal
        // bands, and a stronger contrast (it was -55 % to +30 %) read as dark ripple lines across it.
        float baseMix = (1.0 - smoothstep(0.03, 0.12, h - wt.z)) * (1.0 - smoothstep(20.0, 40.0, footprint));
        if (baseMix > 0.0) {
          float mt = baseMottle(p, lod, dlod);
          float mott = mix(1.0, mix(mix(1.12, 1.05, deck), mix(0.72, 0.85, deck), mt), baseMix);
          sun *= mott;
          ambient *= mott;
        }
        vec3 S = (sun + ambient) * sigmaT * 0.99;   // single-scattering albedo of water droplets ~0.99
        float Tstep = exp(-sigmaT * ds);
        L += T * (S - S * Tstep) / sigmaT;
        frontSum += t * T * (1.0 - Tstep);
        frontW += T * (1.0 - Tstep);
        T *= Tstep;
      }
      tPrev = tHere; prevA = hereA; prevF = hereF;
      t += ds;
      first = false;
    }
  }

  // The march stops at T = T_STOP; remap so an absorbed ray is fully opaque (otherwise the sun disc, a
  // hundred times brighter than the cloud, shows through) while thin cloud stays continuous.
  T = max(0.0, (T - T_STOP) / (1.0 - T_STOP));
  float front = frontW > 1e-4 ? frontSum / frontW : tEnd;
  // Distant clouds fade into the horizon haze.
  vec3 behind = behindRadiance(dir, rayUv);
  vec4 hz = hazeAlong(rayUv, front, camY + dir.y * front, behind);
  // The haze's forward-scattering peak around the sun (the aureole) is direct sunlight scattered by the air;
  // the air under a cloud is in its shadow and has none, or a thick cloud base would show a glow where the
  // sun is behind it. Within ~25 degrees of the sun, dim the in-scattering by the mean cloud shadow along the
  // first few kilometres of the path (the aerial-perspective volume only knows the layer's mean shading).
  //
  // Away from the sun the same holds more weakly: below the layer the air in front of a distant cloud is
  // partly in cloud shadow (under an overcast, almost all of it), so its in-scattered sunlight is dimmed by the
  // mean shadow along the path. Beyond the shadow map (40 km) the mean shadow of the cover stands in: without
  // it the far underside of a deck fades into a bright, sunlit-haze band on the horizon.
  //
  // Under a closed deck (uDeckHaze) the volume's haze is already lit only by what the deck lets through
  // (Atmosphere uAirLight, render/sky/cloudSky.ts airScale), as the terrain's is: dimming it again made the haze in
  // front of the deck darker than the terrain's at the same distance, a dark band along the horizon in rain. The
  // exponential fallback's uHazeColor is dimmed the same way: CloudSky.summarize takes it from radiance(), which
  // applies airLight (airScale) to the clear horizon.
  float forward = smoothstep(0.9, 0.99, cosTheta);
  float below = 1.0 - smoothstep(uLayer.x - 200.0, uLayer.x, camY);
  if (T < 0.99 && (forward > 0.0 || below > 0.0)) {
    float len = min(front, forward > 0.0 ? 6000.0 : 16000.0);
    float sh = 0.0;
    for (int k = 0; k < 3; k++) sh += cloudShadow(uCamPos + dir * (len * (float(k) + 0.5) / 3.0));
    sh /= 3.0;
    float farShade = 1.0 - min(uLayer.w, 1.0) * 0.9 * cloudShadowLight.w;
    sh = mix(sh, farShade, smoothstep(12000.0, 40000.0, front) * below);
    hz.rgb *= mix(1.0, sh, max(forward, 0.8 * below * (1.0 - uDeckHaze)));
  }
  L = L * hz.a + hz.rgb * (1.0 - T);

  // Volumetric 3D sub-cloud rain and snow curtains (patchy showers and synoptic frontal rainbands).
  // Marched only when uRainB.w > 0 (skipped at zero cost in fair weather and uniform legacy presets).
  if (uRainB.w > 0.0) {
    float curtainTop = uFrontA.w > 0.5 ? max(uFrontB.z, 2200.0) + 600.0 : uLayer.x + 350.0;
    vec2 rInt = belowInterval(curtainTop, camY, dir.y, k);
    rInt = vec2(max(rInt.x, uNearClip), min(rInt.y, min(tEnd, 45000.0)));
    if (rInt.y > rInt.x + 5.0) {
      float rg = stepGrowth(max(rInt.x, 20.0), rInt.y, 24.0);
      float tr = rInt.x;
      vec3 Lr = vec3(0.0);
      float Tr = 1.0;
      float rFrontSum = 0.0, rFrontW = 0.0;
      float rainPh = mix(hg(cosTheta, 0.55), 1.0 / (4.0 * PI), 0.45);
      float snowPh = mix(hg(cosTheta, 0.65), hg(cosTheta, -0.2), 0.4);
      vec3 sideGrey = vec3(dot(uHazeColor, vec3(0.2126, 0.7152, 0.0722)));
      for (int ri = 0; ri < 24; ri++) {
        if (tr >= rInt.y || Tr < 0.02) break;
        float dsr = min(max(35.0, tr * rg), rInt.y - tr);
        float ts = tr + noise * dsr;
        vec3 pr = uCamPos + dir * ts;
        vec2 hrz = pr.xz - uCamPos.xz;
        pr.y -= dot(hrz, hrz) * uInvTwoR;
        if (pr.y < -120.0) break;
        vec3 pc = precipCurtainAt(pr, deck);
        if (pc.x > 1e-6) {
          float tauSun = pc.z / max(uLightDir.y, 0.18);
          float ph = mix(rainPh, snowPh, pc.y);
          float msR = 0.55 * exp(-0.12 * tauSun) / (4.0 * PI);
          vec3 sunR = lightBase * (ph * exp(-tauSun) + msR);
          vec3 sideSky = mix(uHazeColor, sideGrey, 0.65 * (1.0 - pc.y)) * 0.24;
          vec3 ambR = skyAmb * (0.82 / (1.0 + 0.14 * pc.z)) + sideSky + uGroundRadiance * 0.30;
          // Under a closed deck the rain takes the light of the haze it hangs in, as uniform rain does.
          vec3 Sr = mix((sunR + ambR) * mix(0.56, 0.88, pc.y), uHazeColor, uDeckHaze);
          float Trs = exp(-pc.x * dsr);
          float ar = Tr * (1.0 - Trs);
          Lr += Sr * ar;
          rFrontSum += ts * ar;
          rFrontW += ar;
          Tr *= Trs;
        }
        tr += dsr;
      }
      if (rFrontW > 1e-5) {
        Tr = max(0.0, (Tr - 0.02) / 0.98);
        float rFront = rFrontSum / rFrontW;
        vec4 hzr = hazeAlong(rayUv, rFront, camY + dir.y * rFront, behind);
        Lr = Lr * hzr.a + hzr.rgb * (1.0 - Tr);
        if (T > 0.999) {
          L = Lr;
          T = Tr;
          front = rFront;
          hz = hzr;
        } else if (rFront <= front) {
          L = Lr + Tr * L;
          float wR = 1.0 - Tr, wC = Tr * (1.0 - T) + 1e-4;
          front = (rFront * wR + front * wC) / (wR + wC);
          T *= Tr;
        } else {
          L = L + T * Lr;
          float wC = 1.0 - T, wR = T * (1.0 - Tr) + 1e-4;
          front = (front * wC + rFront * wR) / (wC + wR);
          T *= Tr;
        }
      }
    }
  }

  // Mid-level sheet (altostratus, altocumulus) on the curved sheet altitude, behind the low layer. Patches from
  // the coverage field (uniform 0..1) thresholded for the cover. Altostratus: a broad, smooth sheet whose
  // thickness varies over kilometres. Altocumulus: rounded elements (shape-volume cells) inside the patches,
  // shaded on the side away from the sun. Light: the droplet phase function on the thin parts (bright near the
  // sun), the two-stream diffuse transmission of sunlight and sky light on the thick ones (a grey sheet).
  if (((uMid.x > 0.0 && camY < uMid.y) || (uFrontA.w > 0.5 && camY < 6400.0)) && T > 0.01) {
    float midCoverLocal = uMid.x;
    float midAltLocal = uMid.y;
    bool ac = uMid.z > 0.5;
    vec2 mi = belowInterval(uFrontA.w > 0.5 ? 4700.0 : midAltLocal, camY, dir.y, k);
    if (uFrontA.w > 0.5 && mi.y > 0.0 && mi.y < min(stopDist, uMaxDist * 1.5)) {
      vec2 fm0 = evalFrontMid((uCamPos + dir * mi.y).xz);
      midAltLocal = fm0.y;
      mi = camY < midAltLocal ? belowInterval(midAltLocal, camY, dir.y, k) : vec2(1.0, 0.0);
      if (mi.y > 0.0) {
        vec2 fm1 = evalFrontMid((uCamPos + dir * mi.y).xz);
        midCoverLocal = fm1.x;
        midAltLocal = fm1.y;
        // Frontal mid-level sheets are primarily sloping altostratus wedges.
        if (fm1.x > uMid.x) ac = false;
      } else {
        midCoverLocal = 0.0;
      }
    }
    float tm = mi.y;
    if (midCoverLocal > 0.005 && tm > 0.0 && tm < min(stopDist, uMaxDist * 1.5)) {
      vec3 p = uCamPos + dir * tm;
      float mu = max(dir.y + tm * 2.0 * uInvTwoR, 0.03);
      float footprint = tm * uPixelAngle / sqrt(mu);
      // World frame: the sheet drifts with the wind at its own altitude (uMidOffset, 2-D).
      vec2 q = p.xz + uMidOffset;
      // Altostratus patches from a blurred mip: broad sheets with soft, ragged edges.
      float wl = max(0.0, log2(footprint / MID_TEXEL)) + (ac ? 0.0 : 1.5);
      vec2 uvm = q * CIRRUS_FREQ + vec2(0.37, 0.61);
      float f = blendFields(textureLod(uWeatherTex, uvm, wl).r, textureLod(uWeatherTex, uvm + vec2(0.23, 0.41), wl).g, uEvolve);
      // The threshold runs from above the field's range (cover 0) to below it (cover 1, no gaps). The area with
      // patchy > 0.5 is then about 1.3 * cover - 0.15 of the sky, while the sky model and the lighting pre-step
      // above take cover itself as the area fraction (unconfirmed tuning; not matched).
      float thr = 1.15 - 1.3 * midCoverLocal;
      float patchy = smoothstep(thr - 0.15, thr + 0.15, f);
      float tau = 0.0;
      float shade = 1.0;
      if (patchy > 0.0) {
        float tauFull = ac ? 2.0 : 6.0;
        float tauMean = mix(MID_TAU_MIN, uFrontA.w > 0.5 ? tauFull : uMid.w, midCoverLocal);
        if (ac) {
          float el = max(0.0, log2(footprint / AC_TEXEL));
          vec3 qa = vec3(q.x, 0.37 / AC_FREQ, q.y) * AC_FREQ;
          float e = textureLod(uShapeTex, qa, el).r;
          // Elements thin out toward the edges of a patch.
          float et = mix(0.8, 0.4, patchy);
          float elem = smoothstep(et, et + 0.3, e);
          // The side of an element away from the sun (the cell field rises toward the sun) is shaded.
          vec2 sxz = uLightDir.xz / max(length(uLightDir.xz), 1e-4);
          float es = textureLod(uShapeTex, qa + vec3(sxz.x, 0.0, sxz.y) * (40.0 * AC_FREQ), el).r;
          shade = mix(clamp(1.0 - 6.0 * (es - e), 0.45, 1.4), 1.0, smoothstep(1.0, 3.0, el));
          // Thick, grey centres and thin, bright rims (up to 6 x the patch mean, see MID_TAU_MAX). The ramp on
          // patchy takes the elements to 0 at the patch edge, where et alone leaves them at tau ~0.8.
          tau = elem * elem * tauMean * 6.0 * smoothstep(0.0, 0.25, patchy);
        } else {
          float v = textureLod(uShapeTex, vec3(q.x, 0.61 / AS_FREQ, q.y) * AS_FREQ, max(0.0, log2(footprint / AS_TEXEL))).r;
          tau = patchy * tauMean * mix(0.35, 1.65, v);
        }
      }
      if (tau > 0.0) {
        float fade = smoothstep(-0.02, 0.04, dir.y);
        float alpha = (1.0 - exp(-tau / mu)) * fade;
        float mu0 = max(uLightDir.y, 0.0);
        float direct = exp(-tau / max(mu0, 0.05));
        float scat = max(min(1.0, (2.0 + 3.0 * mu0) / (4.0 + 0.45 * tau)) - direct, 0.0);
        float tSky = 1.0 / (1.0 + 0.1125 * tau);
        float thin = exp(-0.5 * tau);
        vec3 midLight = uLightColor;
#ifdef CLOUDS_ATMOSPHERE
        if (uSunByAltitude > 0.5) midLight = sunAt(midAltLocal);
#endif
        vec3 Ls = midLight * (phase0 * alpha * thin + (mu0 / PI) * scat * (1.0 - thin) * fade) * shade + skyAmbTop * alpha * tSky;
        vec4 hm = hazeAlong(rayUv, tm, midAltLocal, behind);
        L += T * (Ls * hm.a + alpha * hm.rgb);
        // Front distance for reprojection, as for the cirrus below.
        float wCu = 1.0 - T, wMid = T * alpha + 1e-4;
        front = (front * wCu + tm * wMid) / (wCu + wMid);
        T *= 1.0 - alpha;
      }
    }
  }

  // Cirrus: a thin ice-crystal sheet (optical depth ~0.02-0.3) on the curved cirrus altitude. Coverage
  // patches come from the weather map, the fibres from the cirrus texture, both in the deck's own frame
  // with the fibres stretched along the upper wind. Single scattering with an ice-crystal phase function
  // (strong forward peak: bright only near the sun) plus sky light; thin enough for blue sky to show through.
  if ((uCirrus.x > 0.0 || uFrontA.w > 0.5) && camY < uCirrus.y && T > 0.01) {
    vec2 ci = belowInterval(uCirrus.y, camY, dir.y, k);
    float tc = ci.y;
    if (tc > 0.0 && tc < min(stopDist, uMaxDist * 1.5)) {
      vec3 p = uCamPos + dir * tc;
      float cirrusCoverLocal = uFrontA.w > 0.5 ? evalFrontCirrus(p.xz) : uCirrus.x;
      if (cirrusCoverLocal > 0.002) {
        // Sine of the local elevation where the ray crosses the (curved) sheet: sets the slant path.
        float mu = max(dir.y + tc * 2.0 * uInvTwoR, 0.03);
        // The footprint on the sheet stretches by 1 / mu; use the geometric mean of both axes.
        float footprint = tc * uPixelAngle / sqrt(mu);
        vec2 q = vec2(dot(p.xz, uCirrusAxis), dot(p.xz, vec2(-uCirrusAxis.y, uCirrusAxis.x))) + uCirrusOffset;
        float cov = textureLod(uWeatherTex, q * CIRRUS_FREQ, max(0.0, log2(footprint / 60.0))).a;
        float thr = 1.0 - cirrusCoverLocal;
        float patchy = smoothstep(thr, thr + 0.05 + 0.5 * cirrusCoverLocal, cov);
        float lodF = max(0.0, log2(footprint / CIRRUS_FIBRE_TEXEL));
        float f1 = textureLod(uCirrusTex, q * CIRRUS_FIBRE_FREQ, lodF).r;
        float f2 = textureLod(uCirrusTex, q * (CIRRUS_FIBRE_FREQ / 3.0) + vec2(0.0, 0.43), max(0.0, lodF - 1.58)).g;
        // Filaments: a power of the fibre fields. Where the texture is minified the filtered value tends to its
        // mean, so blend toward the mean of the power there and distant cirrus keeps its optical depth.
        // Large strands (f2, 30 km tile) carry the structure seen from afar, fine ones (f1) the detail overhead.
        float lodM = smoothstep(0.0, 4.0, lodF);
        float big = f2 * f2;
        float fine = mix(f1 * f1 * sqrt(f1), 0.29, lodM);
        float strands = big * mix(0.35, 1.0, fine) + 0.25 * fine;
        float tau = patchy * (0.004 + 0.3 * strands) * mix(0.7, 1.3, cirrusCoverLocal);
        float alpha = (1.0 - exp(-tau / mu)) * smoothstep(-0.02, 0.04, dir.y);
        float iceP = 0.5 * hg(cosTheta, 0.85) + 0.5 * hg(cosTheta, 0.3);
        vec3 cirrusLight = uLightColor;
#ifdef CLOUDS_ATMOSPHERE
        if (uSunByAltitude > 0.5) cirrusLight = sunAt(uCirrus.y);
#endif
        vec3 lc = cirrusLight * iceP + skyAmbTop;
        vec4 hc = hazeAlong(rayUv, tc, uCirrus.y, behind);
        vec3 Lc = alpha * (lc * hc.a + hc.rgb);
        L += T * Lc;
        // Front distance for reprojection: opacity-weighted mean of the cumulus front and the cirrus sheet, the
        // sheet where neither has any opacity (clear sky in front of the deck). (A plain max(weights, 1e-4)
        // denominator collapsed the front to ~0 m there: the temporal pass then reprojected the camera position
        // itself, and the history beside every cloud outline against the sky was thrown away.)
        float wCu = 1.0 - T, wCi = T * alpha + 1e-4;
        front = (front * wCu + tc * wCi) / (wCu + wCi);
        T *= 1.0 - alpha;
      }
    }
  }

  // Behind storm cloud or rain the cumulus shows through the storm's transmittance in front of it.
  if (uStormOn > 0.5 && T < 1.0) {
    float w = exp(-stormTauAt(front));
    L *= w;
    T = 1.0 - (1.0 - T) * w;
  }
  outColor = vec4(L, T);
  outAux = vec4(log2(1.0 + front), log2(1.0 + sceneDist), hz.a, dot(behind, vec3(0.2126, 0.7152, 0.0722)));
}
`;
