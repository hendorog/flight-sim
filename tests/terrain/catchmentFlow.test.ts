import * as THREE from 'three';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultWeather, type WeatherSettings } from '../../src/core/types';
import { stormCell } from '../../src/sim/weatherPresets';
import { buildInfrastructure } from '../../src/world/airport/infrastructure';
import { planInfrastructure } from '../../src/world/airport/infrastructurePlan';
import { CatchmentHydrology, catchmentFlow, FLOW_RATIO_MAX } from '../../src/world/terrain/catchmentFlow';
import { hydrology, terrainHeight } from '../../src/world/terrain/heightfield';
import { createDamSpillwayRigs, createRiverNetworkGeometries, type WaterUniforms } from '../../src/world/terrain/water';
import { setWorldSeed } from '../../src/world/worldSeed';

vi.setConfig({ testTimeout: 270_000 });

function makeWeather(overrides: Partial<WeatherSettings> = {}): WeatherSettings {
  return {
    ...defaultWeather(),
    precipType: 'none',
    precipRateMmH: 0,
    storms: [],
    ...overrides,
  };
}

describe('catchment rainfall-runoff, dam regulation & spillway hydraulics', () => {
  beforeEach(() => {
    catchmentFlow.setRunoffOverride(null);
  });

  afterAll(() => {
    catchmentFlow.setRunoffOverride(null);
    setWorldSeed(0);
  });

  it('routes catchment rainfall into rising river discharge and recedes when rain stops; snow stays locked in snowpack', () => {
    setWorldSeed(7);
    const hydro = new CatchmentHydrology();
    hydro.configureWorld([]);

    const dry = makeWeather();
    hydro.update(0, dry, 0);
    expect(hydro.summary.meanFlowRatio).toBeCloseTo(1.0, 2);

    // Sustained warm rain across the catchment swells river discharge and suspended storm silt.
    const heavyRain = makeWeather({ precipType: 'rain', precipRateMmH: 22, windSpeedKt: 20, isaDeviation: 4 });
    hydro.update(240, heavyRain, 240);
    const peakFlow = hydro.summary.meanFlowRatio;
    expect(peakFlow).toBeGreaterThan(1.85);
    expect(hydro.summary.maxFlowRatio).toBeGreaterThan(2.1);
    expect(hydro.summary.meanRainMmH).toBeGreaterThan(15);

    // Verify the spatial uFlowMap texture encodes elevated runoff (.r > neutral 64) and storm silt (.g > 0).
    const texBytes = hydro.texture.image.data as Uint8Array;
    let maxR = 0;
    let maxG = 0;
    for (let i = 0; i < texBytes.length; i += 4) {
      if (texBytes[i] > maxR) maxR = texBytes[i];
      if (texBytes[i + 1] > maxG) maxG = texBytes[i + 1];
    }
    expect(maxR).toBeGreaterThan(Math.round((1.5 / FLOW_RATIO_MAX) * 255));
    expect(maxG).toBeGreaterThan(40);

    // Once rain clears, catchments drain back down toward baseflow over time.
    hydro.update(420, dry, 660);
    expect(hydro.summary.meanFlowRatio).toBeLessThan(peakFlow - 0.35);
    expect(hydro.summary.meanFlowRatio).toBeGreaterThan(0.95);

    // Sub-freezing snowfall produces minimal immediate liquid stormflow compared with warm rain at the same rate.
    const snowHydro = new CatchmentHydrology();
    snowHydro.configureWorld([]);
    snowHydro.update(0, dry, 0);
    const blizzard = makeWeather({ precipType: 'snow', precipRateMmH: 22, windSpeedKt: 20, isaDeviation: -20 });
    snowHydro.update(240, blizzard, 240);
    expect(snowHydro.summary.meanFlowRatio).toBeLessThan(1.35);
    expect(peakFlow - snowHydro.summary.meanFlowRatio).toBeGreaterThan(0.65);
  });

  it('responds locally to an isolated convective cumulonimbus storm cell when stratiform rain is off', () => {
    setWorldSeed(7);
    const rivers = hydrology.rivers!;
    const headwater = rivers[0];

    const hydro = new CatchmentHydrology();
    hydro.configureWorld([]);
    hydro.update(0, makeWeather(), 0);

    const cellWx = makeWeather({
      isaDeviation: 8,
      cloudBaseM: 1800,
      cloudTopM: 4500,
      storms: [
        stormCell({
          northM: headwater.north[2],
          eastM: headwater.east[2],
          topM: 12_500,
          intensity: 0.95,
          radiusM: 6000,
          motionDeg: 0,
          motionKt: 0,
        }),
      ],
    });
    hydro.update(240, cellWx, 240);
    expect(hydro.summary.maxFlowRatio).toBeGreaterThan(1.45);
    expect(hydro.summary.maxFlowRatio).toBeGreaterThan(hydro.summary.meanFlowRatio + 0.2);
  });

  it('seed 7 hydro dam buffers moderate storm peaks, opens Tainter gates & spillway under heavy flood, and tags downstream ribbons', () => {
    setWorldSeed(7);
    const plan = planInfrastructure(terrainHeight);
    expect(plan.dams.length).toBeGreaterThan(0);
    const dam = plan.dams[0];

    catchmentFlow.configureWorld(plan.dams);
    catchmentFlow.update(0, makeWeather(), 0);

    const initDam = catchmentFlow.damsState[0];
    expect(initDam.spillwayM3s).toBe(0);
    expect(initDam.gateOpen).toBe(0);
    expect(initDam.turbineM3s).toBeGreaterThan(0);

    // 1. Moderate rain (~6 mm/h for 60 s): reservoir absorbs the pulse (outflowRatio < inflowRatio, spillway stays closed).
    const modRain = makeWeather({ precipType: 'rain', precipRateMmH: 6.5, windSpeedKt: 14, isaDeviation: 3 });
    catchmentFlow.update(60, modRain, 60);
    const buffered = catchmentFlow.damsState[0];
    expect(buffered.inflowRatio).toBeGreaterThan(1.15);
    expect(buffered.outflowRatio).toBeLessThan(buffered.inflowRatio);
    expect(buffered.spillwayM3s).toBe(0);
    expect(buffered.gateOpen).toBe(0);

    // 2. Sustained torrential rain (28 mm/h): reservoir reaches Full Supply Level, lifts Tainter gates, and roars down the spillway!
    const deluge = makeWeather({ precipType: 'rain', precipRateMmH: 28, windSpeedKt: 24, isaDeviation: 5 });
    catchmentFlow.update(300, deluge, 360);
    const spilling = catchmentFlow.damsState[0];
    expect(spilling.levelOffsetM).toBeGreaterThan(-0.05);
    expect(spilling.gateOpen).toBeGreaterThan(0.25);
    expect(spilling.spillwayM3s).toBeGreaterThan(spilling.baseflowM3s * 0.8);
    expect(spilling.spillFactor).toBeGreaterThan(0.35);
    expect(spilling.outflowRatio).toBeGreaterThan(1.6);

    // 3. Downstream catchment share equals 1.0 right below the dam and attenuates across downstream tributary confluences.
    const hostLine = hydrology.rivers![dam.riverId];
    let damSample = 0;
    let bestD = Infinity;
    for (let i = 0; i < hostLine.north.length; i++) {
      const d = Math.hypot(hostLine.north[i] - dam.north, hostLine.east[i] - dam.east);
      if (d < bestD) {
        bestD = d;
        damSample = i;
      }
    }
    const [shareAtToe] = catchmentFlow.damSharesAt(dam.riverId, Math.min(hostLine.north.length - 1, damSample + 2));
    expect(shareAtToe).toBeGreaterThan(0.92);

    // Walk to the river's coastal/trunk mouth and verify regulated share stays positive and <= shareAtToe.
    let curLine = dam.riverId;
    let hops = 0;
    while ((hydrology.rivers![curLine].joins ?? -1) >= 0 && hops++ < 32) {
      curLine = hydrology.rivers![curLine].joins!;
    }
    const trunk = hydrology.rivers![curLine];
    const [shareAtMouth] = catchmentFlow.damSharesAt(curLine, trunk.north.length - 1);
    expect(shareAtMouth).toBeGreaterThan(0);
    expect(shareAtMouth).toBeLessThanOrEqual(shareAtToe);

    // Verify river network ribbons carry normalized aDamShare attributes matching vertex count.
    const riverGeos = createRiverNetworkGeometries();
    let regulatedVerts = 0;
    for (const g of riverGeos) {
      const ds = g.getAttribute('aDamShare') as THREE.BufferAttribute;
      expect(ds).toBeDefined();
      expect(ds.count).toBe(g.getAttribute('position').count);
      for (let v = 0; v < ds.count; v++) {
        if (ds.getX(v) > 0.05) regulatedVerts++;
      }
      g.dispose();
    }
    expect(regulatedVerts).toBeGreaterThan(20);

    // 4. Verify 3D spillway chute, tailrace & gorge mist rigs + movable steel Tainter gate rigs.
    const uniforms: WaterUniforms = {
      uTime: { value: 1.5 },
      uSkyColor: { value: new THREE.Color(0.3, 0.45, 0.8) },
      uHazeColor: { value: new THREE.Color(0.7, 0.78, 0.88) },
    };
    const rigs = createDamSpillwayRigs(plan.dams, new THREE.Texture(), uniforms);
    expect(rigs.length).toBe(plan.dams.length);
    const rig = rigs[0];
    expect(rig.meshes.length).toBe(3);

    // Compile-patch every spillway material against Three's real standard shader and verify finite vertex positions.
    for (const mat of rig.materials) {
      const src = THREE.ShaderLib.standard;
      const shader = { uniforms: {}, vertexShader: src.vertexShader, fragmentShader: src.fragmentShader };
      (mat.onBeforeCompile as unknown as (s: typeof shader, r: unknown) => void)(shader, null);
      expect(shader.fragmentShader).toContain('// Falls (water.ts');
      expect(shader.fragmentShader).toContain('spGain');
    }
    for (const m of rig.meshes) {
      const pos = m.geometry.getAttribute('position') as THREE.BufferAttribute;
      expect(pos.count).toBeGreaterThan(20);
      for (let i = 0; i < pos.array.length; i++) expect(Number.isFinite(pos.array[i])).toBe(true);
    }

    // Dry spillway state: chute & mist hidden, powerhouse tailrace boil visible!
    catchmentFlow.setRunoffOverride(0.75);
    rig.update(catchmentFlow.damsState[0]);
    expect(rig.meshes[0].visible).toBe(false); // chute
    expect(rig.meshes[1].visible).toBe(true);  // powerhouse tailrace
    expect(rig.meshes[2].visible).toBe(false); // gorge spray

    // Flood spillway state: chute, tailrace, and gorge spray all visible!
    catchmentFlow.setRunoffOverride(3.4);
    rig.update(catchmentFlow.damsState[0]);
    expect(rig.meshes[0].visible).toBe(true);
    expect(rig.meshes[1].visible).toBe(true);
    expect(rig.meshes[2].visible).toBe(true);
    for (const r of rigs) r.dispose();

    const infra = buildInfrastructure(terrainHeight);
    expect(infra.damGates.length).toBe(plan.dams.length);
    expect(infra.damGates[0].maxLiftM).toBeGreaterThan(2.0);
    for (const m of infra.materials) m.dispose();
  });
});
