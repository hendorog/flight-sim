// Spatially distributed catchment rainfall-runoff simulation, kinematic river-network flood routing, and
// hydro-electric dam reservoir storage / turbine / gated-spillway regulation.
//
// Physics overview:
//   1. Sub-catchment nodes (~2.5 km spacing along the world's rivers and major tributaries, sorted upstream ->
//      downstream) sample live atmospheric precipitation (`localPrecipAt`: stratiform drizzle/rain/snow + moving
//      cumulonimbus storm cells from `StormField`, gated by local freezing altitude + upslope orographic enhancement).
//   2. Each node evolves a two-store hillslope hydrograph (soil wetness `0..1.4` + fast stormflow store) and routes
//      discharge `Q` downstream along the channel tree with kinematic-wave lag, splatting natural unregulated runoff
//      ratio `M_nat = Q / Q_base` (`0.18..4.0`) and storm-erosion suspended silt (`0..1`) onto a 64 x 64 `DataTexture`
//      (`uFlowMap`) read by all river, braided-bed and waterfall shaders with zero geometry rebuilds.
//   3. Each sited `HydroDamSite` (`0..2` per world) integrates reservoir storage (`dV/dt = Q_in - Q_turb - Q_spill`):
//      - Below Full Supply Level (`waterLevel`), the reservoir absorbs incoming storm surges and releases regulated
//        turbine flow (`~0.45..1.25x` baseflow), visibly calming and narrowing the downstream river;
//      - Above `waterLevel - 0.08 m`, the 3 radial Tainter spillway gates open progressively (`gateOpen` `0..1`),
//        sending high-velocity whitewater down the spillway chute, hydraulic-jump foam across the stilling apron, and
//        mist plumes down the gorge while surging downstream river flow (`M_dam` up to `4.0x`).
//      - Downstream reaches past undammed side tributaries blend regulated and unregulated flows by exact catchment
//        area conservation: `M(x) = (1 - f_dam) * M_nat(x) + f_dam * M_dam`.

import * as THREE from 'three';
import { clamp, smoothstep } from '../../core/math';
import type { WeatherSettings } from '../../core/types';
import { ISA_SEA_LEVEL } from '../../physics/atmosphere';
import { cellGeometry, makeCellGeometry, type CellGeometry } from '../../physics/weather/cellGeometry';
import { proceduralStorms, StormField, type ActiveStorm } from '../../physics/weather/stormField';
import { emptyLocalPrecip, emptyStormPrecip, LOCAL_RATE_MAX_MMH, stormPrecipAt, stratiformPrecip } from '../../physics/weather/stormPrecip';
import { frontOf, precipPatchyOf } from '../../core/weatherFields';
import { spatialPrecipAt, type SpatialPrecipSample } from '../../physics/weather/rainField';
import { emptyFrontSample, sampleFrontAt, type FrontSample } from '../../physics/weather/weatherFront';
import { isPresent } from '../era/eraState';
import { worldSeed } from '../worldSeed';
import type { HydroDamSite } from '../airport/hydroDamPlan';
import { hydrology, terrainHeight } from './heightfield';

/** World half-extent covered by the 64 x 64 catchment flow texture, m (`[-80 km, +80 km]`, 2.5 km/texel). */
export const FLOW_MAP_HALF_M = 80_000;
export const FLOW_MAP_SIZE = 64;
/** Maximum discharge multiplier encoded in `uFlowMap.r` (`byte 64 ~= 1.0x`, `byte 255 = 4.0x`). */
export const FLOW_RATIO_MAX = 4.0;

/** Nominal specific baseflow yield of temperate mountain/foothill catchments, m³/s per km². */
const BASEFLOW_YIELD_M3S_KM2 = 0.055;
/** Hydrological rate acceleration so rainfall & storm surges visibly evolve over a 5-20 min flight session. */
const HYDRO_TIME_ACCEL = 8.0;

export interface DamFlowState {
  id: string;
  /** Upstream catchment inflow into the reservoir, m³/s, and ratio to nominal baseflow. */
  inflowM3s: number;
  baseflowM3s: number;
  inflowRatio: number;
  /** Live reservoir water surface offset relative to Full Supply Level (`dam.waterLevel`), m (`[-2.8 .. +1.6]`). */
  levelOffsetM: number;
  /** Reservoir storage fraction relative to Full Supply Level (`1.00` = FSL, `> 1` = flood surcharge). */
  fillFraction: number;
  /** Regulated powerhouse turbine discharge, m³/s, and normalized `[0..1]` visual tailrace factor. */
  turbineM3s: number;
  turbineFactor: number;
  /** Radial Tainter spillway gate opening (`0` closed .. `1` fully raised). */
  gateOpen: number;
  /** Spillway chute discharge, m³/s, and normalized `[0..1]` visual chute/spray intensity. */
  spillwayM3s: number;
  spillFactor: number;
  /** Combined downstream release (`turbineM3s + spillwayM3s`), m³/s, and ratio `Q_out / Q_base` (`M_dam`). */
  outflowM3s: number;
  outflowRatio: number;
}

interface ReachNode {
  line: number;
  sample: number;
  north: number;
  east: number;
  elev: number;
  totalAreaKm2: number;
  localAreaKm2: number;
  downstream: number; // index in `nodes`, or -1
  damAtNode: number; // dam index if this node is inside/at a dam reservoir, else -1
  soilWetness: number;
  quickRunoff: number;
  routedQ: number;
  baseQ: number;
  flowRatio: number;
  silt: number;
}

/** Shared 1x1 neutral texture (`1.0x` normal flow, `0` silt) for tests or materials before `TerrainSystem` attaches. */
let neutralTexture: THREE.DataTexture | null = null;
export function neutralFlowMapTexture(): THREE.DataTexture {
  if (!neutralTexture) {
    const data = new Uint8Array([Math.round((1.0 / FLOW_RATIO_MAX) * 255), 0, 0, 255]);
    neutralTexture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    neutralTexture.minFilter = THREE.LinearFilter;
    neutralTexture.magFilter = THREE.LinearFilter;
    neutralTexture.wrapS = THREE.ClampToEdgeWrapping;
    neutralTexture.wrapT = THREE.ClampToEdgeWrapping;
    neutralTexture.needsUpdate = true;
  }
  return neutralTexture;
}

const MAX_WORLD_STORMS = 24;
const QUAD_COORDS = [-48_000, 0, 48_000] as const;

interface StormQuadrant {
  readonly north: number;
  readonly east: number;
  readonly field: StormField;
  cached: ActiveStorm[];
}

export class CatchmentHydrology {
  readonly texture: THREE.DataTexture;
  private readonly texData = new Uint8Array(FLOW_MAP_SIZE * FLOW_MAP_SIZE * 4);
  private readonly gridSumR = new Float32Array(FLOW_MAP_SIZE * FLOW_MAP_SIZE);
  private readonly gridSumS = new Float32Array(FLOW_MAP_SIZE * FLOW_MAP_SIZE);
  private readonly invGridSumW = new Float32Array(FLOW_MAP_SIZE * FLOW_MAP_SIZE).fill(1 / 0.18);
  private splatOffsets = new Int32Array(1);
  private splatCells = new Uint16Array(0);
  private splatWeights = new Float32Array(0);

  /**
   * 3 x 3 pinned `StormField` instances at fixed `{-48, 0, +48} km` centres so `Math.abs(north - kNorth) <= REUSE_M`
   * is ALWAYS true (zero spatial cache thrashing across topologically sorted reach nodes!).
   */
  private readonly stormQuadrants: StormQuadrant[] = QUAD_COORDS.flatMap((north) =>
    QUAD_COORDS.map((east) => ({ north, east, field: new StormField(), cached: [] })),
  );
  private readonly worldStormGeos: CellGeometry[] = Array.from({ length: MAX_WORLD_STORMS }, makeCellGeometry);
  private readonly worldStormReach2 = new Float64Array(MAX_WORLD_STORMS);
  private readonly oneCellArray: [CellGeometry] = [makeCellGeometry()];
  private activeStormCount = 0;
  private nextQuadIdx = 0;
  private stormWxKey = '';
  private readonly precipScratch = emptyLocalPrecip();
  private readonly stormScratch = emptyStormPrecip();

  private builtKey = '';
  private nodes: ReachNode[] = [];
  private dams: HydroDamSite[] = [];
  /** The hydro dams sited in this world (configureWorld). */
  get sites(): readonly HydroDamSite[] {
    return this.dams;
  }
  private damStates: DamFlowState[] = [];
  private damUpstreamNodes: number[][] = [];
  /** Per river line: `[dam0Share, dam1Share]` Float32Arrays when any sample on that line lies downstream of a dam. */
  private lineDamShares = new Map<number, [Float32Array, Float32Array]>();

  private manualRunoff: number | null = null;
  private bootInitialized = false;
  private lastSimTime = 0;
  private accumDt = 0;
  private meanFlowRatio = 1.0;
  private maxFlowRatio = 1.0;
  private meanRainMmH = 0;

  constructor() {
    for (let i = 0; i < FLOW_MAP_SIZE * FLOW_MAP_SIZE; i++) {
      this.texData[i * 4] = Math.round((1.0 / FLOW_RATIO_MAX) * 255);
      this.texData[i * 4 + 3] = 255;
    }
    this.texture = new THREE.DataTexture(this.texData, FLOW_MAP_SIZE, FLOW_MAP_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.needsUpdate = true;
  }

  /** Manual runoff multiplier (`0.2..4.0`), or `null` for automatic physics driven by catchment rainfall over time. */
  get runoffOverride(): number | null {
    return this.manualRunoff;
  }

  setRunoffOverride(value: number | null): void {
    this.manualRunoff = value !== null && Number.isFinite(value) ? clamp(value, 0.2, FLOW_RATIO_MAX) : null;
    if (this.manualRunoff !== null) {
      this.applyOverrideState(this.manualRunoff);
      this.writeFlowTexture();
    }
  }

  /** Summary metrics for UI & automation (`window.__sim.hydrology`). */
  get summary(): {
    mode: 'auto' | 'manual';
    meanFlowRatio: number;
    maxFlowRatio: number;
    meanRainMmH: number;
    dams: readonly DamFlowState[];
  } {
    return {
      mode: this.manualRunoff === null ? 'auto' : 'manual',
      meanFlowRatio: this.meanFlowRatio,
      maxFlowRatio: this.maxFlowRatio,
      meanRainMmH: this.meanRainMmH,
      dams: this.damStates,
    };
  }

  get damsState(): readonly DamFlowState[] {
    return this.damStates;
  }

  /**
   * Fraction `[f_dam0, f_dam1]` (`0..1`) of line `lineIdx` sample `sampleIdx`'s catchment controlled by Dam 0 / Dam 1.
   * Zero upstream of dams, inside reservoirs, and on undammed catchments.
   */
  damSharesAt(lineIdx: number, sampleIdx: number): [number, number] {
    const entry = this.lineDamShares.get(lineIdx);
    if (!entry) return [0, 0];
    const i = clamp(sampleIdx, 0, entry[0].length - 1);
    return [entry[0][i], entry[1][i]];
  }

  /** Build the topological reach graph and dam interception tables for the current world seed & sited hydro dams. */
  configureWorld(dams: readonly HydroDamSite[]): void {
    const key = `${worldSeed()}|${isPresent() ? 'p' : 'e'}|${dams.map((d) => `${d.id}:${d.north.toFixed(0)},${d.east.toFixed(0)}`).join(';')}`;
    if (key === this.builtKey) return;
    this.builtKey = key;
    this.dams = [...dams];
    this.nodes = [];
    this.lineDamShares.clear();
    this.damUpstreamNodes = dams.map(() => []);
    this.bootInitialized = false;
    this.lastSimTime = 0;
    this.accumDt = 0;

    const rivers = hydrology.rivers;
    const lines = rivers ?? [hydrology.river];

    // 1. Locate each dam's host river line & sample index, and propagate `dam.catchmentKm2 / area[i]` downstream!
    const damLoc: Array<{ line: number; sample: number; areaKm2: number }> = [];
    dams.forEach((dam, di) => {
      if (di >= 2) return;
      let bestLine = dam.riverId >= 0 && dam.riverId < lines.length ? dam.riverId : 0;
      let bestSample = 0;
      let bestD = Infinity;
      const searchLines = rivers ? [bestLine, ...lines.keys()] : [0];
      const seen = new Set<number>();
      for (const li of searchLines) {
        if (seen.has(li)) continue;
        seen.add(li);
        const r = lines[li];
        for (let i = 0; i < r.north.length; i++) {
          const d = Math.hypot(r.north[i] - dam.north, r.east[i] - dam.east);
          if (d < bestD) {
            bestD = d;
            bestLine = li;
            bestSample = i;
          }
        }
        if (bestD < 180) break;
      }
      damLoc.push({ line: bestLine, sample: bestSample, areaKm2: dam.catchmentKm2 });

      // Walk downstream from `(bestLine, bestSample)` through `joins` to tag regulated catchment share!
      let curLine = bestLine;
      let startIdx = bestSample;
      let hops = 0;
      while (curLine >= 0 && curLine < lines.length && hops++ < 64) {
        const r = lines[curLine] as { north: Float64Array; east: Float64Array; s: Float64Array; area?: Float64Array; joins?: number };
        const m = r.north.length;
        let shares = this.lineDamShares.get(curLine);
        if (!shares) {
          shares = [new Float32Array(m), new Float32Array(m)];
          this.lineDamShares.set(curLine, shares);
        }
        const arr = shares[di];
        for (let i = startIdx; i < m; i++) {
          const localA = r.area ? Math.max(dam.catchmentKm2, r.area[i]) : dam.catchmentKm2 + Math.max(0, (r.s[i] - r.s[startIdx]) * 0.015);
          arr[i] = clamp(dam.catchmentKm2 / Math.max(1, localA), 0, 1);
        }
        const nextLine = r.joins ?? -1;
        if (nextLine < 0 || nextLine >= lines.length) break;
        const p = lines[nextLine];
        const endN = r.north[m - 1];
        const endE = r.east[m - 1];
        let nearI = 0;
        let nearD = Infinity;
        for (let q = 0; q < p.north.length; q++) {
          const d = Math.hypot(p.north[q] - endN, p.east[q] - endE);
          if (d < nearD) {
            nearD = d;
            nearI = q;
          }
        }
        curLine = nextLine;
        startIdx = nearI;
      }
    });

    // 2. Build coarse hydrological reach nodes (~3.6 km spacing on rivers, dam catchments, and streams >= 10 km²).
    const STEP_M = 3600;
    const damLines = new Set<number>(damLoc.map((d) => d.line));
    const lineNodeIds: Array<Array<{ sample: number; nodeIdx: number }>> = lines.map(() => []);
    for (let li = 0; li < lines.length; li++) {
      const r = lines[li] as { north: Float64Array; east: Float64Array; level: Float64Array; s: Float64Array; area?: Float64Array; kind?: number };
      const m = r.north.length;
      if (m < 2) continue;
      const endArea = r.area ? r.area[m - 1] : 90;
      if (rivers && r.kind === 1 && endArea < 10 && !damLines.has(li) && !this.lineDamShares.has(li)) continue;
      let nextS = 0;
      let prevA = 0;
      for (let i = 0; i < m; i++) {
        if (r.s[i] < nextS && i !== m - 1) continue;
        nextS = r.s[i] + STEP_M;
        const totA = r.area ? Math.max(0.5, r.area[i]) : 35 + 0.004 * r.s[i];
        const locA = Math.max(0.4, totA - prevA);
        prevA = totA;
        const nodeIdx = this.nodes.length;
        this.nodes.push({
          line: li,
          sample: i,
          north: r.north[i],
          east: r.east[i],
          elev: Math.max(0, r.level[i]),
          totalAreaKm2: totA,
          localAreaKm2: locA,
          downstream: -1,
          damAtNode: -1,
          soilWetness: 0.35,
          quickRunoff: 0,
          routedQ: totA * BASEFLOW_YIELD_M3S_KM2,
          baseQ: totA * BASEFLOW_YIELD_M3S_KM2,
          flowRatio: 1.0,
          silt: 0,
        });
        lineNodeIds[li].push({ sample: i, nodeIdx });
      }
    }

    // Fallback grid nodes if a test terrain has an empty river.
    if (this.nodes.length === 0) {
      for (let gz = -2; gz <= 2; gz++) {
        for (let gx = -2; gx <= 2; gx++) {
          const n = gz * 12000;
          const e = gx * 12000;
          this.nodes.push({
            line: 0,
            sample: 0,
            north: n,
            east: e,
            elev: Math.max(0, terrainHeight(n, e)),
            totalAreaKm2: 25,
            localAreaKm2: 25,
            downstream: -1,
            damAtNode: -1,
            soilWetness: 0.35,
            quickRunoff: 0,
            routedQ: 25 * BASEFLOW_YIELD_M3S_KM2,
            baseQ: 25 * BASEFLOW_YIELD_M3S_KM2,
            flowRatio: 1.0,
            silt: 0,
          });
        }
      }
    }

    // Link nodes along each line and across confluences (`joins`), then sort topological upstream -> downstream!
    for (let li = 0; li < lines.length; li++) {
      const list = lineNodeIds[li];
      for (let k = 0; k < list.length - 1; k++) {
        this.nodes[list[k].nodeIdx].downstream = list[k + 1].nodeIdx;
      }
      if (list.length > 0) {
        const r = lines[li] as { north: Float64Array; east: Float64Array; joins?: number };
        const j = r.joins ?? -1;
        if (j >= 0 && j < lines.length && lineNodeIds[j].length > 0) {
          const endN = r.north[r.north.length - 1];
          const endE = r.east[r.east.length - 1];
          const p = lines[j];
          let bestNode = lineNodeIds[j][0].nodeIdx;
          let bestD = Infinity;
          for (const cand of lineNodeIds[j]) {
            const d = Math.hypot(p.north[cand.sample] - endN, p.east[cand.sample] - endE);
            if (d < bestD) {
              bestD = d;
              bestNode = cand.nodeIdx;
            }
          }
          const lastIdx = list[list.length - 1].nodeIdx;
          if (bestNode !== lastIdx) this.nodes[lastIdx].downstream = bestNode;
        }
      }
    }

    // Compute hop depth to mouth for topological upstream -> downstream ordering.
    const hopsToMouth = new Int32Array(this.nodes.length);
    for (let i = 0; i < this.nodes.length; i++) {
      let cur = i;
      let h = 0;
      while (this.nodes[cur].downstream >= 0 && h < this.nodes.length) {
        cur = this.nodes[cur].downstream;
        h++;
      }
      hopsToMouth[i] = h;
    }
    const order = Array.from({ length: this.nodes.length }, (_, i) => i).sort((a, b) => hopsToMouth[b] - hopsToMouth[a] || a - b);
    const oldToNew = new Int32Array(this.nodes.length);
    order.forEach((oldIdx, newIdx) => (oldToNew[oldIdx] = newIdx));
    this.nodes = order.map((oldIdx) => {
      const nd = this.nodes[oldIdx];
      return { ...nd, downstream: nd.downstream >= 0 ? oldToNew[nd.downstream] : -1 };
    });

    // Recompute consistent cumulative `baseQ` down the topological tree so `Q / baseQ === 1.0` at steady fair weather!
    const accArea = new Float64Array(this.nodes.length);
    for (let i = 0; i < this.nodes.length; i++) {
      const nd = this.nodes[i];
      accArea[i] += nd.localAreaKm2;
      nd.baseQ = Math.max(0.02, accArea[i] * BASEFLOW_YIELD_M3S_KM2);
      nd.routedQ = nd.baseQ;
      if (nd.downstream >= 0) accArea[nd.downstream] += accArea[i];
    }

    this.precomputeSplatKernel();

    // Initialize dam states and map the reservoir inflow nodes right above each dam!
    this.damStates = dams.map((dam, di) => {
      const loc = damLoc[di];
      // Find nodes on `loc.line` at or just upstream of `loc.sample` (within the reservoir basin).
      const inflowNodes: number[] = [];
      for (let ni = 0; ni < this.nodes.length; ni++) {
        const nd = this.nodes[ni];
        if (nd.line === loc?.line && nd.sample <= (loc?.sample ?? 0)) {
          const ds = nd.downstream >= 0 ? this.nodes[nd.downstream] : null;
          if (!ds || ds.line !== loc.line || ds.sample > loc.sample) {
            inflowNodes.push(ni);
            nd.damAtNode = di;
          }
        }
      }
      if (inflowNodes.length === 0 && this.nodes.length > 0) {
        let bestNi = 0;
        let bestD = Infinity;
        for (let ni = 0; ni < this.nodes.length; ni++) {
          const d = Math.hypot(this.nodes[ni].north - dam.north, this.nodes[ni].east - dam.east);
          if (d < bestD) {
            bestD = d;
            bestNi = ni;
          }
        }
        inflowNodes.push(bestNi);
      }
      this.damUpstreamNodes[di] = inflowNodes;

      const baseQ = Math.max(1.5, dam.catchmentKm2 * BASEFLOW_YIELD_M3S_KM2);
      const initTurb = baseQ * 0.80;
      return {
        id: dam.id,
        inflowM3s: baseQ,
        baseflowM3s: baseQ,
        inflowRatio: 1.0,
        levelOffsetM: -0.30,
        fillFraction: 0.97,
        turbineM3s: initTurb,
        turbineFactor: 0.64,
        gateOpen: 0,
        spillwayM3s: 0,
        spillFactor: 0,
        outflowM3s: initTurb,
        outflowRatio: 0.80,
      };
    });

    this.writeFlowTexture();
  }

  /** Step catchment rainfall, runoff routing, and hydro dam storage / spillway discharge. */
  update(dt: number, weather: WeatherSettings, simTime: number): void {
    const simAdvance = simTime > this.lastSimTime ? simTime - this.lastSimTime : 0;
    this.lastSimTime = simTime;
    const stepDt = Math.max(dt, simAdvance);

    if (!this.bootInitialized) {
      this.bootInitialized = true;
      this.warmStartFromWeather(weather, simTime);
      this.writeFlowTexture();
      return;
    }

    if (this.manualRunoff !== null) {
      this.applyOverrideState(this.manualRunoff);
      if (stepDt > 0) {
        this.accumDt += stepDt;
        if (this.accumDt >= 0.25) {
          this.accumDt = 0;
          this.writeFlowTexture();
        }
      }
      return;
    }

    if (!(stepDt > 0)) return;
    this.accumDt += stepDt;
    if (this.accumDt < 0.5) return;
    const dtSub = Math.min(this.accumDt, 3600);
    this.accumDt = 0;

    // Sub-step in <= 5 s increments so fast `run=` jumps integrate smoothly and stably.
    const nSteps = Math.max(1, Math.ceil(dtSub / 5));
    const h = dtSub / nSteps;
    const staggerStorms = nSteps === 1;
    for (let s = 0; s < nSteps; s++) {
      this.stepPhysics(h, weather, simTime - dtSub + (s + 1) * h, staggerStorms);
    }
    this.writeFlowTexture();
  }

  /**
   * Refresh deduplicated `CellGeometry` list across the 3 x 3 pinned `StormField` quadrants once per hydro step
   * (staggering at most 1 quadrant rebuild per live frame when `CLOCK_REUSE_S` rolls over so main-thread cost stays < 0.5 ms!).
   */
  private prepareStormGeometries(weather: WeatherSettings, simTime: number, stagger: boolean): void {
    stratiformPrecip(weather, this.precipScratch);
    const centerField = this.stormQuadrants[4].field;
    const cape = centerField.convective(weather).capeJkg;

    if (!proceduralStorms(weather)) {
      const explicitCells = centerField.select(weather, simTime, 0, 0);
      const count = Math.min(explicitCells.length, MAX_WORLD_STORMS);
      for (let i = 0; i < count; i++) {
        const g = this.worldStormGeos[i];
        cellGeometry(explicitCells[i], weather, simTime, g, cape);
        const anvilDist = Math.hypot(g.anvilX - g.x, g.anvilZ - g.z) + g.anvilRadius;
        const reach = Math.max(1.8 * g.radius, anvilDist) + 1500;
        this.worldStormReach2[i] = reach * reach;
      }
      this.activeStormCount = count;
      return;
    }

    const wxKey = `${weather.isaDeviation}|${weather.qnhHpa}|${weather.cloudCover}|${weather.cloudBaseM}|${weather.cloudTopM}|${weather.cloudType ?? 'auto'}|${weather.windDirectionDeg}|${weather.windSpeedKt}`;
    const wxChanged = wxKey !== this.stormWxKey;
    if (wxChanged) this.stormWxKey = wxKey;

    // Fast path: check centre quadrant first — `windowMax` depends only on `weather`, so if 0 and no cells are live,
    // no procedural storm exists anywhere in the world!
    const centerCells = centerField.select(weather, simTime, 0, 0);
    this.stormQuadrants[4].cached = centerCells.map((c) => ({ ...c }));

    if (wxChanged || !stagger) {
      for (let q = 0; q < this.stormQuadrants.length; q++) {
        if (q === 4) continue;
        const quad = this.stormQuadrants[q];
        quad.cached = quad.field.select(weather, simTime, quad.north, quad.east).map((c) => ({ ...c }));
      }
    } else {
      let anyCached = centerCells.length > 0;
      if (!anyCached) {
        for (let q = 0; q < this.stormQuadrants.length; q++) {
          if (this.stormQuadrants[q].cached.length > 0) {
            anyCached = true;
            break;
          }
        }
      }
      if (!anyCached) {
        this.activeStormCount = 0;
        return;
      }
      // Refresh one non-centre quadrant per hydro step so candidate rebuilds never bunch onto one frame!
      let q = this.nextQuadIdx % this.stormQuadrants.length;
      if (q === 4) q = (q + 1) % this.stormQuadrants.length;
      this.nextQuadIdx = (q + 1) % this.stormQuadrants.length;
      const quad = this.stormQuadrants[q];
      quad.cached = quad.field.select(weather, simTime, quad.north, quad.east).map((c) => ({ ...c }));
    }

    // Deduplicate active cells by `id`, keeping the copy from the nearest quadrant (highest `weight` / `rain`).
    const byId = new Map<number, ActiveStorm>();
    for (let q = 0; q < this.stormQuadrants.length; q++) {
      for (const c of this.stormQuadrants[q].cached) {
        if (c.rain <= 0 && c.anvil <= 0) continue;
        const prev = byId.get(c.id);
        if (!prev || c.weight > prev.weight) byId.set(c.id, c);
      }
    }
    let count = 0;
    for (const c of byId.values()) {
      if (count >= MAX_WORLD_STORMS) break;
      const g = this.worldStormGeos[count];
      cellGeometry(c, weather, simTime, g, cape);
      if (g.rain <= 0 && g.hail <= 0) continue;
      const anvilDist = Math.hypot(g.anvilX - g.x, g.anvilZ - g.z) + g.anvilRadius;
      const reach = Math.max(1.8 * g.radius, anvilDist) + 1500;
      this.worldStormReach2[count] = reach * reach;
      count++;
    }
    this.activeStormCount = count;
  }

  /** Fast per-node liquid rain rate (mm/h) using pre-evaluated stratiform / patchy / frontal rain + bounding-culled `worldStormGeos`. */
  private readonly spatialScratch: SpatialPrecipSample = { type: 'none', rateMmH: 0, extinctionPerM: 0, cloudEnvelope: 0 };
  private readonly frontScratch: FrontSample = emptyFrontSample();
  private liquidRainAt(weather: WeatherSettings, simTime: number, north: number, east: number, elev: number): number {
    const front = frontOf(weather);
    const spatialOn = typeof weather.cloudCover === 'number' && (precipPatchyOf(weather) || front !== undefined);
    let type = this.precipScratch.type;
    let rateMmH = this.precipScratch.rateMmH;
    if (spatialOn) {
      const sp = spatialPrecipAt(weather, simTime, north, east, elev + 10, this.spatialScratch);
      type = sp.type;
      rateMmH = sp.rateMmH;
    }
    let hailMmH = 0;

    if (this.activeStormCount > 0) {
      const z = -north;
      let sRain = 0;
      let sHail = 0;
      for (let c = 0; c < this.activeStormCount; c++) {
        const g = this.worldStormGeos[c];
        const dx = east - g.x;
        const dz = z - g.z;
        if (dx * dx + dz * dz > this.worldStormReach2[c]) continue;
        this.oneCellArray[0] = g;
        const sp = stormPrecipAt(this.oneCellArray, 1, east, elev, z, this.stormScratch);
        sRain += sp.rainMmH;
        sHail += sp.hailMmH;
      }
      if (sRain > 0 || sHail > 0) {
        if (sRain > rateMmH) type = 'rain';
        rateMmH = clamp(rateMmH + sRain, 0, LOCAL_RATE_MAX_MMH);
        hailMmH = sHail;
      }
    }

    if (rateMmH <= 0 && hailMmH <= 0) return 0;
    const frontTemp = front ? sampleFrontAt(front, weather, simTime, north, east, this.frontScratch).tempDeltaK : 0;
    const tempK = ISA_SEA_LEVEL.temperature + weather.isaDeviation + frontTemp - 0.0065 * Math.min(elev, 11_000);
    // Below `-1.5°C` (`271.65 K`) dry snow locks into the snowpack with zero immediate flash runoff; near `0°C` wet
    // sleet contributes partial meltwater, and warm rain on mountain catchments gets upslope orographic enhancement!
    const meltShare = clamp((tempK - 271.65) / 2.8, 0.0, 1.0);
    const liquidShare = type === 'snow' ? 0.18 * meltShare : meltShare;
    const orographic = 1 + 0.32 * clamp(elev / 1400, 0, 1.2) * clamp(weather.windSpeedKt / 18, 0.2, 1.4);
    return (rateMmH * liquidShare + 0.45 * hailMmH * meltShare) * orographic;
  }

  /** Pre-spin antecedent catchment moisture when booting directly into a rain / thunderstorm preset. */
  private warmStartFromWeather(weather: WeatherSettings, simTime: number): void {
    if (this.manualRunoff !== null) {
      this.applyOverrideState(this.manualRunoff);
      return;
    }
    this.prepareStormGeometries(weather, simTime, false);
    let rainSum = 0;
    for (const nd of this.nodes) {
      const rain = this.liquidRainAt(weather, simTime, nd.north, nd.east, nd.elev);
      rainSum += rain;
      if (rain > 0.15) {
        // Booting into active rain: assume rain has been falling ~25 min in the catchment already so rivers show realistic response!
        nd.soilWetness = clamp(0.38 + 0.58 * (1 - Math.exp(-rain / 9)), 0.35, 1.3);
        const eqQuick = clamp(Math.pow(rain / 5.5, 0.88) * (0.45 + 0.65 * nd.soilWetness), 0, 3.0);
        nd.quickRunoff = 0.62 * eqQuick;
        nd.silt = clamp(0.55 * smoothstep(2.0, 18.0, rain), 0, 0.9);
      } else {
        nd.soilWetness = 0.35;
        nd.quickRunoff = 0;
        nd.silt = 0;
      }
    }
    this.meanRainMmH = this.nodes.length > 0 ? rainSum / this.nodes.length : 0;

    // Route steady-state initial flows down the tree.
    const inQ = new Float64Array(this.nodes.length);
    for (let i = 0; i < this.nodes.length; i++) {
      const nd = this.nodes[i];
      const baseFactor = clamp(0.35 + (0.65 / 0.35) * nd.soilWetness, 0.22, 1.9); // 1.0 at soilWetness = 0.35
      const localQ = nd.localAreaKm2 * BASEFLOW_YIELD_M3S_KM2 * (baseFactor + nd.quickRunoff);
      nd.routedQ = inQ[i] + localQ;
      nd.flowRatio = clamp(nd.routedQ / nd.baseQ, 0.2, FLOW_RATIO_MAX);
      if (nd.downstream >= 0) inQ[nd.downstream] += nd.routedQ;
    }

    // Warm-start dam reservoirs: fair weather sits below FSL (`-0.30 m`, buffering); heavy rain presets start near/at spill!
    this.dams.forEach((dam, di) => {
      const st = this.damStates[di];
      if (!st) return;
      const inRatio = this.computeDamInflowRatio(di);
      st.inflowRatio = inRatio;
      st.inflowM3s = st.baseflowM3s * inRatio;
      if (inRatio > 1.55) {
        // Heavy rain/storm preset at boot: reservoir has filled into the spillway operating zone!
        st.levelOffsetM = clamp(-0.04 + 0.48 * (inRatio - 1.45), -0.04, 1.15);
      } else if (inRatio > 1.1) {
        st.levelOffsetM = -0.18 + 0.1 * (inRatio - 1.1);
      } else {
        st.levelOffsetM = -0.30;
      }
      this.evalDamOutflow(dam, st);
    });
    this.refreshSummaryMetrics();
  }

  private stepPhysics(dt: number, weather: WeatherSettings, simTime: number, staggerStorms = false): void {
    const dtHydro = dt * HYDRO_TIME_ACCEL;
    this.prepareStormGeometries(weather, simTime, staggerStorms);
    const n = this.nodes.length;
    const inQ = new Float64Array(n);
    const inSiltQ = new Float64Array(n);
    let rainSum = 0;

    for (let i = 0; i < n; i++) {
      const nd = this.nodes[i];
      const rain = this.liquidRainAt(weather, simTime, nd.north, nd.east, nd.elev);
      rainSum += rain;

      // 1. Soil moisture balance: wets up during rain, drains toward fair-weather baseflow (`0.35`) when dry.
      const wetTarget = rain > 0.05 ? clamp(0.35 + 0.95 * (1 - Math.exp(-rain / 10)), 0.35, 1.35) : 0.35;
      const tauSoil = rain > 0.05 ? 900 : 2600;
      nd.soilWetness += (wetTarget - nd.soilWetness) * (1 - Math.exp(-dtHydro / tauSoil));

      // 2. Hillslope quick stormflow: small steep headwaters respond faster than broad lowland basins!
      const runoffCoeff = 0.28 + 0.72 * smoothstep(0.32, 1.05, nd.soilWetness);
      const quickTarget = rain > 0.1 ? clamp(Math.pow(rain / 4.8, 0.86) * runoffCoeff * 1.35, 0, 3.1) : 0;
      const areaLag = 1 + 0.22 * Math.sqrt(Math.min(250, nd.totalAreaKm2));
      const tauQuick = (quickTarget > nd.quickRunoff ? 240 : 680) * areaLag;
      nd.quickRunoff += (quickTarget - nd.quickRunoff) * (1 - Math.exp(-dtHydro / tauQuick));

      // 3. Local runoff + kinematic routing from upstream reach nodes.
      const baseFactor = clamp(0.35 + (0.65 / 0.35) * nd.soilWetness, 0.22, 1.9);
      const localQ = nd.localAreaKm2 * BASEFLOW_YIELD_M3S_KM2 * (baseFactor + nd.quickRunoff);
      const targetRoutedQ = inQ[i] + localQ;
      const tauRoute = clamp(75 + 14 * Math.sqrt(nd.totalAreaKm2), 75, 420);
      nd.routedQ += (targetRoutedQ - nd.routedQ) * (1 - Math.exp(-dtHydro / tauRoute));
      nd.flowRatio = clamp(nd.routedQ / nd.baseQ, 0.18, FLOW_RATIO_MAX);

      // 4. Storm-erosion suspended silt: generated on wet hillslopes under heavy rain and advected downstream.
      const localSilt = clamp(smoothstep(1.5, 16.0, rain) * 0.85 + 0.35 * smoothstep(0.6, 2.2, nd.quickRunoff), 0, 1);
      const targetSilt = (inSiltQ[i] + localQ * localSilt) / Math.max(0.02, targetRoutedQ);
      const tauSilt = targetSilt > nd.silt ? 220 : 900;
      nd.silt = clamp(nd.silt + (targetSilt - nd.silt) * (1 - Math.exp(-dtHydro / tauSilt)), 0, 1);

      if (nd.downstream >= 0) {
        inQ[nd.downstream] += nd.routedQ;
        inSiltQ[nd.downstream] += nd.routedQ * nd.silt;
      }
    }
    this.meanRainMmH = n > 0 ? rainSum / n : 0;

    // 5. Step hydro-dam reservoir storage & spillway gate hydraulics!
    this.dams.forEach((dam, di) => {
      const st = this.damStates[di];
      if (!st) return;
      const inRatio = this.computeDamInflowRatio(di);
      st.inflowRatio = inRatio;
      st.inflowM3s = st.baseflowM3s * inRatio;

      // Effective active flood-control residence timescale: scales with sqrt(reservoirAreaKm2) so larger impounded lakes
      // buffer noticeably more storm volume before reaching Full Supply Level, while responding within a flight session!
      const lakeScale = clamp(Math.sqrt(Math.max(0.2, dam.reservoirAreaKm2) / 1.0), 0.7, 1.65);
      const storageTauHydro = 950 * lakeScale;
      this.evalDamOutflow(dam, st);
      const netRatio = (st.inflowM3s - st.outflowM3s) / Math.max(0.5, st.baseflowM3s);
      st.levelOffsetM = clamp(st.levelOffsetM + netRatio * (dtHydro / storageTauHydro), -2.6, 1.55);
      this.evalDamOutflow(dam, st);
    });

    this.refreshSummaryMetrics();
  }

  private computeDamInflowRatio(damIdx: number): number {
    const up = this.damUpstreamNodes[damIdx];
    if (!up || up.length === 0) return this.meanFlowRatio;
    let qSum = 0;
    let bSum = 0;
    for (const ni of up) {
      qSum += this.nodes[ni].routedQ;
      bSum += this.nodes[ni].baseQ;
    }
    return bSum > 0 ? clamp(qSum / bSum, 0.2, FLOW_RATIO_MAX) : 1.0;
  }

  /** Evaluate turbine dispatch, Tainter spillway gate opening, and total downstream release for `st.levelOffsetM`. */
  private evalDamOutflow(dam: HydroDamSite, st: DamFlowState): void {
    const usableDepth = Math.max(12, dam.wallHeight - 6);
    st.fillFraction = clamp(1 + st.levelOffsetM / usableDepth, 0.1, 1.12);

    // Powerhouse turbines: maintain environmental residual flow (`0.24x`) when drawn down, ~0.88x normal generation at `-0.30 m`,
    // ramping to rated turbine capacity (`1.28x` baseflow) as reservoir approaches Full Supply Level (`0.0 m`).
    const turbRatio = clamp(0.24 + 1.04 * smoothstep(-2.2, 0.05, st.levelOffsetM), 0.22, 1.28);
    st.turbineM3s = st.baseflowM3s * turbRatio;
    st.turbineFactor = clamp((turbRatio - 0.20) / 1.08, 0, 1);

    // Gated ogee spillway: Tainter gates crack open at `-0.06 m` (just below FSL) and lift to full flood capacity by `+0.62 m` surcharge!
    const gate = smoothstep(-0.06, 0.62, st.levelOffsetM);
    st.gateOpen = gate;
    if (gate > 0.002) {
      // Spillway bay capacity sized to pass up to ~3.2x catchment baseflow (~4.5x combined with turbines) at full gate lift.
      const maxSpillM3s = Math.max(st.baseflowM3s * 3.1, dam.spillHalfWidth * 0.9);
      st.spillwayM3s = maxSpillM3s * Math.pow(gate, 1.35);
      st.spillFactor = clamp(Math.pow(gate, 0.72), 0, 1);
    } else {
      st.spillwayM3s = 0;
      st.spillFactor = 0;
    }

    st.outflowM3s = st.turbineM3s + st.spillwayM3s;
    st.outflowRatio = clamp(st.outflowM3s / st.baseflowM3s, 0.22, FLOW_RATIO_MAX);
  }

  /** Apply an explicit manual catchment runoff multiplier (`?runoff=` or menu slider) consistently to rivers & dams. */
  private applyOverrideState(mult: number): void {
    const silt = clamp(smoothstep(1.15, 3.0, mult) * 0.88, 0, 0.94);
    for (const nd of this.nodes) {
      nd.flowRatio = mult;
      nd.routedQ = nd.baseQ * mult;
      nd.silt = silt;
    }
    this.dams.forEach((dam, di) => {
      const st = this.damStates[di];
      if (!st) return;
      st.inflowRatio = mult;
      st.inflowM3s = st.baseflowM3s * mult;
      // Below ~1.25x, dam scales turbine generation (`0.24x..1.26x`); above 1.25x, reservoir reaches FSL and opens spillway gates!
      if (mult <= 1.25) {
        st.levelOffsetM = -2.2 + 2.12 * clamp((mult - 0.2) / 1.05, 0, 1);
      } else {
        st.levelOffsetM = clamp(-0.04 + 0.72 * ((mult - 1.25) / (FLOW_RATIO_MAX - 1.25)), -0.04, 0.95);
      }
      this.evalDamOutflow(dam, st);
    });
    this.refreshSummaryMetrics();
  }

  private refreshSummaryMetrics(): void {
    let sum = 0;
    let peak = 0;
    for (const nd of this.nodes) {
      sum += nd.flowRatio;
      if (nd.flowRatio > peak) peak = nd.flowRatio;
    }
    this.meanFlowRatio = this.nodes.length > 0 ? sum / this.nodes.length : 1;
    this.maxFlowRatio = this.nodes.length > 0 ? peak : 1;
  }

  /** Precompute CSR Gaussian splat weights once per world so `writeFlowTexture()` runs in < 0.05 ms with zero `Math.exp`. */
  private precomputeSplatKernel(): void {
    const N = FLOW_MAP_SIZE;
    const cellM = (2 * FLOW_MAP_HALF_M) / N;
    const sumW = new Float32Array(N * N).fill(0.18);
    const offsets = new Int32Array(this.nodes.length + 1);
    const cellsTmp: number[] = [];
    const weightsTmp: number[] = [];

    for (let i = 0; i < this.nodes.length; i++) {
      offsets[i] = cellsTmp.length;
      const nd = this.nodes[i];
      const fx = (nd.east + FLOW_MAP_HALF_M) / cellM - 0.5;
      const fz = (-nd.north + FLOW_MAP_HALF_M) / cellM - 0.5;
      const cx = Math.round(fx);
      const cz = Math.round(fz);
      const areaW = 0.6 + 0.45 * Math.log10(1 + nd.totalAreaKm2);
      for (let dz = -2; dz <= 2; dz++) {
        const iz = cz + dz;
        if (iz < 0 || iz >= N) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const ix = cx + dx;
          if (ix < 0 || ix >= N) continue;
          const d2 = (ix - fx) * (ix - fx) + (iz - fz) * (iz - fz);
          const w = areaW * Math.exp(-0.55 * d2);
          const k = iz * N + ix;
          cellsTmp.push(k);
          weightsTmp.push(w);
          sumW[k] += w;
        }
      }
    }
    offsets[this.nodes.length] = cellsTmp.length;
    this.splatOffsets = offsets;
    this.splatCells = new Uint16Array(cellsTmp);
    this.splatWeights = new Float32Array(weightsTmp);
    for (let k = 0; k < N * N; k++) {
      this.invGridSumW[k] = 1 / Math.max(1e-5, sumW[k]);
    }
  }

  /** Splat all reach nodes onto the 64 x 64 spatial `uFlowMap` (`x = east`, `y = -north` in Three.js `vWaterPos.xz`). */
  private writeFlowTexture(): void {
    const totalTexels = FLOW_MAP_SIZE * FLOW_MAP_SIZE;
    const bgFlow = this.meanFlowRatio * 0.18;
    const bgSilt = clamp(smoothstep(1.4, 3.0, this.meanFlowRatio) * 0.45, 0, 0.7) * 0.18;
    this.gridSumR.fill(bgFlow);
    this.gridSumS.fill(bgSilt);

    const offsets = this.splatOffsets;
    const cells = this.splatCells;
    const weights = this.splatWeights;
    const nNodes = this.nodes.length;
    for (let i = 0; i < nNodes; i++) {
      const nd = this.nodes[i];
      const r = nd.flowRatio;
      const s = nd.silt;
      for (let p = offsets[i], pEnd = offsets[i + 1]; p < pEnd; p++) {
        const k = cells[p];
        const w = weights[p];
        this.gridSumR[k] += r * w;
        this.gridSumS[k] += s * w;
      }
    }

    const rainByte = Math.round(clamp(this.meanRainMmH / 25, 0, 1) * 255);
    let dirty = false;
    for (let k = 0; k < totalTexels; k++) {
      const invW = this.invGridSumW[k];
      const ratio = clamp(this.gridSumR[k] * invW, 0.15, FLOW_RATIO_MAX);
      const silt = clamp(this.gridSumS[k] * invW, 0, 1);
      const b0 = Math.round((ratio / FLOW_RATIO_MAX) * 255);
      const b1 = Math.round(silt * 255);
      const off = k * 4;
      if (this.texData[off] !== b0 || this.texData[off + 1] !== b1 || this.texData[off + 2] !== rainByte) {
        this.texData[off] = b0;
        this.texData[off + 1] = b1;
        this.texData[off + 2] = rainByte;
        this.texData[off + 3] = 255;
        dirty = true;
      }
    }
    if (dirty) this.texture.needsUpdate = true;
  }
}

/** Process-wide catchment & dam hydrology coordinator shared by TerrainSystem, AirportSystem and the Weather UI. */
export const catchmentFlow = new CatchmentHydrology();
