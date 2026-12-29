// How the present day's fields look: what grows in a parcel (fields.ts lays the parcels out) and the marks that
// farming and the ground leave in it - tramlines, seed-row streaks, furrows with relief, windrows, part-worked fields,
// flattened corn, damp hollows and old stream courses that run on from field to field, worn gateways and stock paths.
//
// Every pattern is filtered over the pixel's footprint, taken from the ground position itself: a parcel's own
// coordinates jump at its edges, and derivatives of them would leave specks along every boundary. Patterns average to
// about 1, so a field keeps its colour as they fade with distance.

import { SOIL_ALBEDO } from './soils';

const v3 = (c: readonly number[]): string => `vec3(${c.map((x) => x.toFixed(3)).join(', ')})`;

/** What a parcel carries (cropKind in the shader). */
const KIND = { grazed: 0, uncut: 1, mown: 2, hay: 3, young: 4, ripe: 5, ploughed: 6, stubble: 7, maize: 8, rape: 9 } as const;
const is = (...k: Array<keyof typeof KIND>): string => `(${k.map((n) => `kind == ${KIND[n]}`).join(' || ')})`;

/** Functions (global scope; after bandCover and stripe). */
export const FIELD_CROPS_FNS = /* glsl */ `
// What a parcel carries: an early-summer mix of grazed and uncut pasture, hay meadows being mown, green and ripening
// cereals, bare and stubble fields, young maize and rapeseed. 'pasture' in [0, 1] is the regional share of grassland.
int cropKind(float id, float pasture) {
  if (id < pasture) {
    float k = fract(id * 7.31);
    return k < 0.35 ? ${KIND.grazed} : k < 0.62 ? ${KIND.uncut} : k < 0.85 ? ${KIND.mown} : ${KIND.hay};
  }
  id = (id - pasture) / (1.0 - pasture) * 0.7 + 0.3;
  return id < 0.52 ? ${KIND.young} : id < 0.64 ? ${KIND.ripe} : id < 0.76 ? ${KIND.ploughed} : id < 0.86 ? ${KIND.stubble} : id < 0.975 ? ${KIND.maize} : ${KIND.rape};
}
// Its mean colour (linear albedo). Soils are warm browns to tans (hue 20-45 degrees).
vec3 cropAlbedo(int kind, float id, float pasture) {
  float v = 0.76 + 0.48 * fract(id * 17.0);
  float hue = fract(id * 23.7) - 0.5;
  vec3 greenShift = vec3(1.0 + 0.3 * hue, 1.0, 1.0 - 0.45 * hue);
  float sub = fract(((id - pasture) / (1.0 - pasture) * 0.7 + 0.3) * 41.3);
  if (kind == ${KIND.grazed}) return vec3(0.046, 0.078, 0.029) * v * greenShift;
  if (kind == ${KIND.uncut}) return vec3(0.052, 0.088, 0.030) * v * greenShift;
  if (kind == ${KIND.mown}) return vec3(0.080, 0.098, 0.043) * v;
  if (kind == ${KIND.hay}) return vec3(0.125, 0.115, 0.060) * v;
  if (kind == ${KIND.young}) return vec3(0.056, 0.094, 0.030) * v * greenShift;
  if (kind == ${KIND.ripe}) return mix(vec3(0.20, 0.165, 0.072), vec3(0.15, 0.15, 0.06), sub) * v;
  if (kind == ${KIND.ploughed}) return (sub < 0.35 ? ${v3(SOIL_ALBEDO.moistLoam)} : sub < 0.7 ? ${v3(SOIL_ALBEDO.loam)} : sub < 0.9 ? ${v3(SOIL_ALBEDO.drySilt)} : ${v3(SOIL_ALBEDO.clay)}) * (0.85 + 0.3 * fract(id * 17.0));
  if (kind == ${KIND.stubble}) return vec3(0.215, 0.175, 0.098) * v;
  if (kind == ${KIND.maize}) return mix(${v3(SOIL_ALBEDO.maizeDark)}, ${v3(SOIL_ALBEDO.maizeLight)}, sub) * v;
  return vec3(0.125, 0.125, 0.045) * v;
}
// Lines every 'period' m, 'halfW' m either side: their coverage of a pixel fw m wide, less its mean (0 far away).
float rowLines(float x, float period, float halfW, float fw) {
  float d = abs(fract(x / period + 0.5) - 0.5) * period;
  return (bandCover(d, halfW, 0.25 * halfW, fw) - 2.0 * halfW / period) * (1.0 - smoothstep(0.2, 0.5, fw / period));
}
// Alternate machine passes (+1 / -1), 0 far away.
float rowPasses(float x, float width, float fw) {
  float s = clamp((abs(fract(x / width) - 0.5) - 0.25) * width / max(fw, 0.3) + 0.5, 0.0, 1.0) * 2.0 - 1.0;
  return s * (1.0 - smoothstep(0.2, 0.45, fw / width));
}
`;

/** The parcel's colour 'crop' and its relief 'farmSlope' (in the farm block; pc, pasture, townParcel in scope). */
export const FIELD_CROPS_GLSL = /* glsl */ `
  // Rows run along the parcel's columns: world direction (east, north) = (-sin a, cos a); three.js xz.
  vec2 rowDir = vec2(-sin(pc.angle), -cos(pc.angle));
  vec2 acrossDir = vec2(cos(pc.angle), -sin(pc.angle));
  vec2 fDx = dFdx(tXZ);
  vec2 fDy = dFdy(tXZ);
  float fwX = max(abs(dot(fDx, acrossDir)) + abs(dot(fDy, acrossDir)), 1e-3);
  float fwY = max(abs(dot(fDx, rowDir)) + abs(dot(fDy, rowDir)), 1e-3);
  // Headlands: a band along both ends of the field where the machines turned, worked across the rows.
  float headW = 12.0 + 12.0 * fract(pc.id * 13.1);
  float endD = min(pc.local.y, pc.size.y - pc.local.y);
  float head = clamp((headW - endD) / max(fwY, 1.0) + 0.5, 0.0, 1.0);
  bool turned = head > 0.5;
  vec2 rc = turned ? pc.local.yx : pc.local;   // across the rows, along them
  float rFwX = turned ? fwY : fwX;
  // Some fields are half done: mown, ploughed or cut as far as a line between two passes.
  if (townParcel < 0.5) {
    float part = fract(pc.id * 53.7);
    int other = kind == ${KIND.mown} ? ${KIND.uncut} : kind == ${KIND.hay} ? ${KIND.mown} : kind == ${KIND.ploughed} ? ${KIND.stubble} : kind == ${KIND.ripe} ? ${KIND.stubble} : kind;
    if (part < 0.34 && other != kind) {
      float workX = floor(pc.size.x * (0.25 + 1.5 * part) / 6.0) * 6.0;
      float undone = clamp((pc.local.x - workX) / max(fwX, 0.4) + 0.5, 0.0, 1.0);
      crop = mix(crop, cropAlbedo(other, pc.id, pasture), undone);
      if (undone > 0.5) kind = other;
    }
  }
  bool bare = ${is('ploughed', 'maize')};
  bool corn = ${is('young', 'ripe', 'rape')};
  bool grass = ${is('grazed', 'uncut')};
  soil = bare ? 1.0 : 0.0;
  // The ground under the fields, the same across their boundaries: damp hollows, dry crests, and the winding courses
  // of streams long since drained. Bare soil shows them in its own colour, crops by how well they grow.
  float ground = (texture(tNoise, rot2(tXZ, 0.35) * (1.0 / 1150.0)).g - 0.5) * 2.5;
  float bend = texture(tNoise, rot2(tXZ, 1.3) * (1.0 / 2300.0)).r - 0.5;
  float course = 1.0 - smoothstep(0.004, 0.02, abs(bend));
  float damp = 0.55 * ground + 0.75 * course;
  // The parcel's own patches: how it was sown, fed and rolled (neighbouring fields differ).
  vec2 lp = pc.local + pc.id * vec2(5731.0, 2917.0);
  float broad = (texture(tNoise, lp * (1.0 / 330.0)).r - 0.5) * 1.6 + (texture(tNoise, lp * (1.0 / 91.0)).g - 0.5) * 1.1;
  vec4 fine = (texture(tNoise, lp * (1.0 / 29.0)) - 0.5) * 2.5;
  // Streaks along the rows: spreader and seeder passes, each a little heavier or lighter than the next.
  float streak = (texture(tNoise, vec2(rc.x * (1.0 / 85.0), rc.y * (1.0 / 1400.0)) + pc.id * vec2(7.3, 3.1)).b - 0.5) * 2.5;
  float ga = pc.id * 40.0;
  float tone = 0.14 * dot(vec2(cos(ga), sin(ga)), pc.local / pc.size - 0.5);
  if (bare) tone += 0.2 * broad - 0.17 * damp + 0.05 * streak + 0.07 * fine.a;
  else if (corn) tone += 0.13 * broad - 0.1 * damp + 0.075 * streak + 0.06 * fine.a;
  else if (grass) tone += 0.13 * broad - 0.08 * damp + 0.09 * fine.a;
  else tone += 0.12 * broad - 0.06 * damp + 0.06 * streak + 0.06 * fine.a;
  crop *= clamp(1.0 + tone, 0.45, 1.6);
  // Thin, dry growth goes yellow, damp ground green (and damp soil a cooler brown).
  float dry = clamp(0.6 * broad - 0.5 * damp, -1.0, 1.0);
  crop *= bare ? vec3(1.0 + 0.04 * dry, 1.0, 1.0 - 0.06 * dry) : vec3(1.0 + (${is('ripe', 'stubble', 'hay')} ? 0.04 : 0.16) * dry, 1.0, 1.0 - 0.1 * dry);
  vec3 tV = normalize(cameraPosition - tP);
  float vAlong = dot(tV.xz, rowDir) / max(length(tV.xz), 1e-4);
  float vAcross = sqrt(max(0.0, 1.0 - vAlong * vAlong));
  float oblique = 1.0 - 0.6 * clamp(tV.y, 0.0, 1.0);
  if (!grass) {
    // Looking along the rows shows the shaded gaps between them, across them only the lit tops.
    crop *= 1.0 + (bare ? 0.2 : 0.12) * (0.5 - mix(abs(vAlong), vAcross, head)) * oblique;
    // Alternate passes lean their own way, light and dark by turns - the striping of fields from the air.
    float passW = ${is('mown', 'hay')} ? 6.0 : bare ? 4.0 : 12.0;
    float amp = kind == ${KIND.mown} ? 0.16 : bare ? 0.05 : 0.07;
    crop *= 1.0 + amp * rowPasses(rc.x, passW, rFwX) * mix(vAlong, vAcross, head) * oblique;
    crop *= 1.0 - 0.07 * head;
  }
  // The gateway, at one corner: ground worn bare by wheels and hooves, fading into the field.
  vec2 gate = vec2(fract(pc.id * 91.0) < 0.5 ? 5.0 : pc.size.x - 5.0, fract(pc.id * 37.0) < 0.5 ? 5.0 : pc.size.y - 5.0);
  float worn = 1.0 - smoothstep(3.0, 15.0, length((pc.local - gate) * vec2(1.0, 0.8)) + 4.0 * fine.r);
  if (corn || kind == ${KIND.stubble}) {
    // Tramlines: the sprayer's pair of wheel tracks, round the headland and up and down the field.
    float x = turned ? rc.x - 11.0 : rc.x;
    float tram = rowLines(x - 0.95, 24.0, 0.24, rFwX) + rowLines(x + 0.95, 24.0, 0.24, rFwX);
    crop = mix(crop, crop * 0.45 + vec3(0.02, 0.015, 0.008), tram * (kind == ${KIND.stubble} ? 0.5 : 0.9));
  }
  if (kind == ${KIND.ripe}) {
    // Corn beaten flat by wind and rain, in swirls: paler, showing the straw.
    float flatW = smoothstep(0.5, 0.95, (texture(tNoise, lp * vec2(1.0 / 170.0, 1.0 / 260.0)).a - 0.5) * 2.5 + 0.25 * fine.g);
    crop *= 1.0 + flatW * (0.16 + 0.14 * fine.b);
  }
  if (kind == ${KIND.hay}) {
    // Windrows: the hay raked into thick pale rows on the shorn grass.
    float w = rowLines(rc.x + 0.45 * fine.r + 0.8 * streak, 6.0, 0.6, max(rFwX, 0.5));
    crop *= 1.0 + 0.36 * w * clamp(0.9 + 0.7 * fine.b, 0.2, 1.5);
    farmSlope += (turned ? rowDir : acrossDir) * sin(rc.x * ${(2 * Math.PI / 6).toFixed(5)}) * 0.25 * (1.0 - smoothstep(0.8, 2.0, rFwX));
  }
  if (kind == ${KIND.mown}) crop *= 1.0 + 0.18 * rowLines(rc.x + 0.2 * fine.r, 3.0, 0.45, max(rFwX, 0.4));
  if (bare) {
    // Furrows and ridges with their relief, broken by clods; young maize in rows along them.
    float period = kind == ${KIND.maize} ? 0.75 : 0.55;
    float keep = 1.0 - smoothstep(0.2, 0.5, rFwX / period);
    if (keep > 0.0) {
      float ph = (rc.x + 0.05 * fine.g) * 6.2831853 / period;
      float even = 0.75 + 0.35 * (texture(tNoise, lp * (1.0 / 5.3)).r - 0.5) * 2.5;
      crop *= 1.0 + 0.2 * keep * cos(ph) * even;
      farmSlope += (turned ? rowDir : acrossDir) * sin(ph) * 0.9 * keep * even;
    }
    if (kind == ${KIND.maize}) crop = mix(crop, vec3(0.040, 0.085, 0.026) * (1.0 + 0.15 * fine.a), clamp(0.4 + 0.12 * broad + 0.1 * damp + 0.5 * rowLines(rc.x, 0.75, 0.15, max(rFwX, 0.12)), 0.0, 1.0));
  }
  if (grass) {
    // Rank tufts round dung and in damp spots, bitten turf between.
    float tuft = smoothstep(0.45, 1.1, fine.b + 0.35 * damp);
    crop = mix(crop, crop * vec3(0.66, 0.78, 0.66), tuft * (kind == ${KIND.grazed} ? 0.75 : 0.4));
    if (kind == ${KIND.uncut}) crop = mix(crop, crop * vec3(1.45, 1.22, 1.1), smoothstep(0.2, 1.2, fine.r + 0.5 * broad) * 0.5); // seed heads
    if (kind == ${KIND.grazed}) {
      // The path the stock tread from the gate to their trough, and the bare ring round it.
      vec2 trough = pc.size * (0.35 + 0.3 * vec2(fract(pc.id * 71.0), fract(pc.id * 29.0)));
      vec2 way = trough - gate;
      float along = clamp(dot(pc.local - gate, way) / dot(way, way), 0.0, 1.0);
      float off = length(pc.local - gate - way * along + vec2(way.y, -way.x) * ((fract(pc.id * 19.0) - 0.5) * 0.5 * sin(along * (2.5 + 5.0 * fract(pc.id * 43.0))) * (1.0 - along) * along * 4.0));
      worn = max(worn, 0.7 * bandCover(off, 0.45, 0.3, max(fwX, fwY)));
      worn = max(worn, 1.0 - smoothstep(2.0, 6.0, length(pc.local - trough) + 1.5 * fine.r));
    }
  }
  if (!bare) crop = mix(crop, vec3(0.150, 0.118, 0.078) * (1.0 + 0.2 * fine.a), worn * (kind == ${KIND.grazed} ? 0.8 : 0.5) * (1.0 - townParcel));
`;

/**
 * Where the fields give way to open grassland. The land cover fades over a hundred metres and more, but a plough stops
 * at a line: cut the weight there, with a strip of rank grass along it. (farmW, meadow in scope.)
 */
export const FARM_EDGE_GLSL = /* glsl */ `
// (Derivatives outside the branch: inside it they are undefined along its edge.)
vec2 farmGrad = vec2(dFdx(farmW), dFdy(farmW));
float farmFoot = max(length(dFdx(tXZ)), length(dFdy(tXZ)));
if (farmW > 0.001 && farmW < 0.999) {
  float perM = max(length(farmGrad) / max(farmFoot, 1e-3), 1e-3);
  float inM = (farmW - 0.5) / perM + 1.2 * sD.r;                          // m inside the last furrow
  float w = max(2.0, farmFoot);
  meadow *= 1.0 - 0.18 * clamp((2.5 - abs(inM + 2.0)) / w + 0.5, 0.0, 1.0) * min(1.0, 5.0 / farmFoot);
  farmW = clamp(inM / w + 0.5, 0.0, 1.0);
}
`;

/** Open grassland close to: tussocks, rushes in the damp, paler bents - structure a few metres across. (A mip level
 * soft, and no stronger than this: more looks better in a still and shimmers in flight.) */
export const MEADOW_DETAIL_GLSL = /* glsl */ `
if (forestW < 0.995) {
  vec4 nM = (texture(tNoise, rot2(tXZ, 1.1) * (1.0 / 21.0), 1.0) - 0.5) * 2.5;
  vec4 nT = (texture(tNoise, rot2(tXZ, 2.7) * (1.0 / 6.3), 1.0) - 0.5) * 2.5;
  float tuft = smoothstep(0.35, 1.0, nM.a + 0.35 * nT.g + 0.3 * (tBio.z - 0.4));
  float bents = smoothstep(0.25, 1.1, nM.r + 0.4 * sC.b + 0.3 * nT.b);
  meadow *= 1.02 + 0.06 * nT.r + 0.05 * nM.g;
  meadow = mix(meadow, meadow * vec3(0.62, 0.74, 0.62), tuft * 0.45);
  meadow = mix(meadow, meadow * vec3(1.5, 1.27, 1.15), bents * 0.32);
}
`;
