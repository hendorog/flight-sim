// Cloud-coupled patchy precipitation (`rainField.ts`, `localPrecipAt`) and synoptic weather fronts
// (`weatherFront.ts`, `WindField`, `createEnvironment`, `CloudModel`, `catchmentFlow`).

import { Vector4 } from 'three';
import { describe, expect, it } from 'vitest';
import { DEG, KT } from '../../src/core/math';
import { defaultWeather, type SurfaceType, type WeatherSettings } from '../../src/core/types';
import { effectiveVisibilityM, frontOf, frontPositionAt, precipExtinctionPerM } from '../../src/core/weatherFields';
import { createEnvironment, type TerrainProvider } from '../../src/physics/environment';
import { spatialPrecipAt, writeRainUniforms } from '../../src/physics/weather/rainField';
import { emptyLocalPrecip, localPrecipAt } from '../../src/physics/weather/stormPrecip';
import { emptyFrontSample, sampleFrontAt } from '../../src/physics/weather/weatherFront';
import { CloudModel, extendedLayerTopM } from '../../src/render/clouds/cloudModel';
import { SimPhysics } from '../../src/sim/SimPhysics';
import { applyWeatherPreset, reanchorStorms, weatherFront, weatherPresetById } from '../../src/sim/weatherPresets';
import type { SimContext } from '../../src/core/context';

const flatTerrain = (elev = 120): TerrainProvider => ({
  height: () => elev,
  normal: () => ({ x: 0, y: 0, z: -1 }),
  surface: (): SurfaceType => 'grass',
});

describe('cloud-coupled patchy precipitation', () => {
  it('never precipitates under a clear sky (cloudCover = 0) or above the cloud layer', () => {
    const clear: WeatherSettings = {
      ...defaultWeather(),
      cloudCover: 0,
      precipType: 'rain',
      precipRateMmH: 10,
      precipPatchy: true,
    };
    const out = emptyLocalPrecip();
    for (let n = -20_000; n <= 20_000; n += 2500) {
      for (let e = -20_000; e <= 20_000; e += 2500) {
        expect(localPrecipAt(clear, [], 0, 0, n, e, 300, out).rateMmH).toBe(0);
      }
    }

    const showers = applyWeatherPreset(defaultWeather(), weatherPresetById('showers')!);
    for (let n = -20_000; n <= 20_000; n += 2500) {
      for (let e = -20_000; e <= 20_000; e += 2500) {
        // Well above the nominal 2250 m cloud tops: completely dry in the clear air above the clouds!
        expect(localPrecipAt(showers, [], 0, 0, n, e, 3200, out).rateMmH).toBe(0);
      }
    }
  });

  it('rains only in localized areas strictly under parent clouds at scattered/broken cover, keeping clear-air visibility crisp', () => {
    const showers = applyWeatherPreset(defaultWeather(), weatherPresetById('showers')!);
    expect(effectiveVisibilityM(showers)).toBe(showers.visibilityM);

    const sp = { type: 'none' as const, rateMmH: 0, extinctionPerM: 0, cloudEnvelope: 0 };
    const lp = emptyLocalPrecip();
    let total = 0;
    let raining = 0;
    let peakRate = 0;
    for (let n = -30_000; n <= 30_000; n += 1000) {
      for (let e = -30_000; e <= 30_000; e += 1000) {
        total++;
        spatialPrecipAt(showers, 0, n, e, 400, sp);
        localPrecipAt(showers, [], 0, 0, n, e, 400, lp);
        expect(lp.rateMmH).toBeCloseTo(sp.rateMmH, 9);
        if (sp.rateMmH > 0) {
          raining++;
          peakRate = Math.max(peakRate, sp.rateMmH);
          // Every single raining point sits strictly inside a thick parent cloud envelope!
          expect(sp.cloudEnvelope).toBeGreaterThanOrEqual(0.85);
        }
      }
    }
    const wetShare = raining / total;
    console.log(`[showers] wetFraction=${wetShare.toFixed(3)} peakMmH=${peakRate.toFixed(2)}`);
    expect(wetShare).toBeGreaterThan(0.1);
    expect(wetShare).toBeLessThan(0.45);
    expect(peakRate).toBeGreaterThan(showers.precipRateMmH!);

    // Carburettor moisture: dry air in sunny gaps between showers, saturated inside an active shower shaft!
    const env = createEnvironment({ weather: showers, terrain: flatTerrain() });
    let drySpread = 0;
    let wetSpread = Infinity;
    for (let n = -15_000; n <= 15_000; n += 1000) {
      const r = localPrecipAt(showers, [], 0, 0, n, 2000, 400, lp).rateMmH;
      const spread = env.moisture(400, n, 2000, 0).dewPointSpread;
      if (r === 0) drySpread = Math.max(drySpread, spread);
      if (r > 3) wetSpread = Math.min(wetSpread, spread);
    }
    expect(drySpread).toBeGreaterThan(5);
    expect(wetSpread).toBe(0);
  });

  it('rains at about the set rate under an overcast, and counts the extinction once between the haze and the curtains', () => {
    const w = applyWeatherPreset(defaultWeather(), weatherPresetById('rain')!);
    const sp = { type: 'none' as const, rateMmH: 0, extinctionPerM: 0, cloudEnvelope: 0 };
    const rates: number[] = [];
    for (let n = -12_000; n <= 12_000; n += 500) for (let e = -12_000; e <= 12_000; e += 500) {
      spatialPrecipAt(w, 0, n, e, 5, sp);
      if (sp.rateMmH > 0.1) rates.push(sp.rateMmH);
    }
    rates.sort((a, b) => a - b);
    const set = w.precipRateMmH!;
    console.log(`[rain preset] set=${set} median=${rates[rates.length >> 1].toFixed(2)} max=${rates[rates.length - 1].toFixed(2)}`);
    expect(rates[rates.length >> 1]).toBeGreaterThan(0.7 * set);
    expect(rates[rates.length - 1]).toBeLessThan(1.4 * set);

    const b = new Vector4();
    writeRainUniforms(w, 0, false, new Vector4(), b);
    const haze = 3.912 / effectiveVisibilityM(w) - 3.912 / w.visibilityM;
    const full = precipExtinctionPerM('rain', set);
    expect(haze + b.w * full).toBeCloseTo(full, 9);
  });
});

describe('synoptic weather fronts', () => {
  it('models an advancing cold front: steep towering cloud wall, narrow heavy rainband, wind veer, cooling, pressure trough and post-frontal clearing', () => {
    const w = applyWeatherPreset(defaultWeather(), weatherPresetById('coldfront')!);
    const front = frontOf(w)!;
    // Unit axis along front motion (FROM 295 deg -> ESE): ahead is +u, behind is -u.
    const a = front.fromDeg * DEG;
    const uN = -Math.cos(a);
    const uE = -Math.sin(a);
    // Point at signed offset `d` from the surface front (at cross = 0, wave = 2400*sin(1.1) + 1100*sin(-0.7) ~= 1430 m).
    const posAt = (fromOriginM: number) => ({ north: uN * fromOriginM, east: uE * fromOriginM });

    const pre = sampleFrontAt(front, w, 0, posAt(15_000).north, posAt(15_000).east, emptyFrontSample()); // s ~ +27.4 km (warm sector ahead)
    const wall = sampleFrontAt(front, w, 0, posAt(-12_000).north, posAt(-12_000).east, emptyFrontSample()); // s ~ +0.4 km (frontal squall wall)
    const post = sampleFrontAt(front, w, 0, posAt(-32_000).north, posAt(-32_000).east, emptyFrontSample()); // s ~ -19.6 km (post-frontal clearing)

    console.log(
      `[coldFront] pre(cover=${pre.cover.toFixed(2)}, top=${pre.topM.toFixed(0)}, vis=${pre.visibilityM.toFixed(0)}) ` +
        `wall(cover=${wall.cover.toFixed(2)}, base=${wall.baseM.toFixed(0)}, top=${wall.topM.toFixed(0)}, rain=${wall.precipPotentialMmH.toFixed(1)}, up=${wall.updraftMs.toFixed(2)}) ` +
        `post(cover=${post.cover.toFixed(2)}, tempDelta=${post.tempDeltaK.toFixed(1)}, vis=${post.visibilityM.toFixed(0)})`,
    );

    // Cloud wall vs warm sector & post-frontal clearing
    expect(wall.cover).toBeGreaterThan(0.95);
    expect(wall.baseM).toBeLessThan(pre.baseM - 400);
    expect(wall.topM).toBeGreaterThan(5000);
    expect(wall.precipPotentialMmH).toBeGreaterThan(15);
    expect(post.cover).toBeLessThan(0.3);
    expect(pre.precipPotentialMmH).toBe(0);
    expect(post.precipPotentialMmH).toBe(0);

    // Local precipitation at ground inside the cold-front rainband vs dry sectors ahead/behind, and never type='none' when rate > 0
    const out = emptyLocalPrecip();
    expect(localPrecipAt(w, [], 0, 0, posAt(-12_000).north, posAt(-12_000).east, 350, out).rateMmH).toBeGreaterThan(8);
    expect(localPrecipAt(w, [], 0, 0, posAt(15_000).north, posAt(15_000).east, 350, out).rateMmH).toBe(0);
    expect(localPrecipAt(w, [], 0, 0, posAt(-32_000).north, posAt(-32_000).east, 350, out).rateMmH).toBe(0);
    for (let d = -35_000; d <= 30_000; d += 1000) {
      for (const alt of [300, 420, 650, 1200]) {
        const pt = posAt(d);
        localPrecipAt(w, [], 0, 0, pt.north, pt.east, alt, out);
        if (out.rateMmH > 0) expect(out.type).not.toBe('none');
      }
    }

    // Air-mass physics through createEnvironment: wind shift, frontal updraft, temperature drop & trough
    const env = createEnvironment({ weather: w, terrain: flatTerrain() });
    const meanPre = env.windField.breakdown({ x: posAt(15_000).north, y: posAt(15_000).east, z: -500 }, 0).mean;
    const meanPost = env.windField.breakdown({ x: posAt(-32_000).north, y: posAt(-32_000).east, z: -500 }, 0).mean;
    const dirPre = ((Math.atan2(-meanPre.y, -meanPre.x) * 180) / Math.PI + 360) % 360;
    const dirPost = ((Math.atan2(-meanPost.y, -meanPost.x) * 180) / Math.PI + 360) % 360;
    const veer = ((dirPost - dirPre + 540) % 360) - 180;
    expect(veer).toBeGreaterThan(35);
    const wPre = env.wind({ x: posAt(15_000).north, y: posAt(15_000).east, z: -500 }, 0);
    const wWall = env.wind({ x: posAt(-10_500).north, y: posAt(-10_500).east, z: -500 }, 0);
    expect(-wWall.z).toBeGreaterThan(-wPre.z + 0.8); // upward frontal lift (-z is up in NED)

    const atmPre = env.atmosphere(300, posAt(15_000).north, posAt(15_000).east, 0);
    const atmWall = env.atmosphere(300, posAt(-12_000).north, posAt(-12_000).east, 0);
    const atmPost = env.atmosphere(300, posAt(-32_000).north, posAt(-32_000).east, 0);
    expect(atmPost.temperature).toBeLessThan(atmPre.temperature - 6);
    expect(atmWall.pressure).toBeLessThan(atmPre.pressure - 200);
    expect(atmPost.pressure).toBeGreaterThan(atmWall.pressure + 250);
    expect(post.visibilityM).toBeGreaterThanOrEqual(65_000);
  });

  it('models an approaching warm front: leading cirrus -> downward-sloping altostratus -> lowering nimbostratus rain shield -> milder warm sector', () => {
    const w = applyWeatherPreset(defaultWeather(), weatherPresetById('warmfront')!);
    const front = frontOf(w)!;
    const a = front.fromDeg * DEG;
    const uN = -Math.cos(a);
    const uE = -Math.sin(a);
    const atS = (sTarget: number) => {
      // along - (-16000) + 1430 ~= sTarget => along ~= sTarget - 17430
      const d = sTarget - 17_430;
      return sampleFrontAt(front, w, 0, uN * d, uE * d, emptyFrontSample());
    };

    const farAhead = atS(40_000);
    const midAhead = atS(22_000);
    const nimbo = atS(6_000);
    const warmSector = atS(-16_000);

    console.log(
      `[warmFront] +40km(ci=${farAhead.cirrusCover.toFixed(2)}, midAlt=${farAhead.midAltM.toFixed(0)}) ` +
        `+22km(mid=${midAhead.midCover.toFixed(2)}, midAlt=${midAhead.midAltM.toFixed(0)}, base=${midAhead.baseM.toFixed(0)}) ` +
        `+6km(cover=${nimbo.cover.toFixed(2)}, base=${nimbo.baseM.toFixed(0)}, rain=${nimbo.precipPotentialMmH.toFixed(1)}) ` +
        `warm(tempDelta=${warmSector.tempDeltaK.toFixed(1)})`,
    );

    expect(farAhead.cirrusCover).toBeGreaterThan(0.75);
    expect(farAhead.midAltM).toBeGreaterThan(midAhead.midAltM + 1000); // altostratus slopes down toward the front!
    expect(midAhead.midCover).toBeGreaterThan(0.7);
    expect(nimbo.cover).toBeGreaterThan(0.98);
    expect(nimbo.baseM).toBeLessThan(midAhead.baseM - 700); // nimbostratus base lowers steadily toward the surface front!
    expect(nimbo.precipPotentialMmH).toBeGreaterThan(4);
    expect(warmSector.tempDeltaK).toBeGreaterThan(5);
  });

  it('expands CloudModel layer bounds for a front and keeps frontal position continuous across scenario resets', () => {
    const w = applyWeatherPreset(defaultWeather(), weatherPresetById('coldfront')!);
    const m = new CloudModel();
    m.update({ weather: w, simTime: 0 } as unknown as SimContext, 0.016);
    expect(m.uniforms.uFrontA.value.w).toBe(1);
    expect(m.uniforms.uLayer.value.x).toBeLessThan(600);
    expect(m.uniforms.uLayer.value.y).toBe(extendedLayerTopM(w));
    expect(m.uniforms.uLayer.value.y).toBeGreaterThan(6000);
    expect(m.uniforms.uRainB.value.w).toBe(1);

    // Propagates at speedKt and stays anchored across a SimPhysics reset
    const p = new SimPhysics({ weather: w });
    p.reset('cruise', w);
    p.step(60);
    const posBefore = frontPositionAt(frontOf(w)!, p.time);
    expect(posBefore).toBeCloseTo(-11_000 + 20 * KT * p.time, 3);
    p.reset('cruise', w);
    expect(p.time).toBe(0);
    expect(frontPositionAt(frontOf(w)!, 0)).toBeCloseTo(posBefore, 5);

    // Also reanchorStorms directly
    const w2 = applyWeatherPreset(defaultWeather(), weatherPresetById('warmfront')!, 900);
    expect(frontPositionAt(frontOf(w2)!, 900)).toBeCloseTo(-16_000, 6);
    reanchorStorms(w2, 900, 0);
    expect(frontPositionAt(frontOf(w2)!, 0)).toBeCloseTo(-16_000, 6);
  });
});
