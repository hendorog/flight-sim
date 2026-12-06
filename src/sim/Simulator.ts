// The application shell: boots every module in dependency order, owns the SimContext and SimCommands,
// runs the frame loop and exposes the automation hooks (window.__sim, window.__ready).
//
// FRAME ORDER (one requestAnimationFrame):
//   input -> physics (fixed steps + interpolation) -> pose ctx.aircraftRoot -> aircraft visual -> cameras
//   -> sky/lighting (needs the final camera) -> terrain, airport -> instrument panel, UI, audio
//   -> PostPipeline.render (scene, aerial perspective, clouds, bloom, exposure, tone map)
// Subsystems receive the simulated time that actually elapsed this frame (0 while paused; less than wall
// time x time scale when the physics hits its CPU budget, see SimPhysics); UI, cameras and exposure use wall
// time internally where they must keep working while paused. The local time of day advances with it.
//
// FLIGHT SCHOOL (docs/instructor-spec.md; src/training/TrainingSystem.ts): created after the UI; its update runs
// after panel.update with the frame's simulated dt (indicated signals need fresh instrument readings). During a
// lesson it owns Enter, Shift+Enter, R, [, Tab and Shift+R (section 5.9), caps the time scale, gates the A key,
// and adds the lesson to the resume snapshot (schema 2). With no lesson active nothing here changes free flight.
//
// THE ERA (Deep Time, src/world/era) is chosen once, at boot, before anything else (eraChoice.ts: URL era=, stored
// preference, else the present day): the constructor calls setEra() right after parseParams, so the weather preset,
// the physics environment, the airport, the terrain (and its workers, via the setup broadcast) all see it. Another era
// is a reload (commands.setEra). The present day takes every path exactly as before eras existed; a prehistoric era
// has no Flight School (TrainingSystem not constructed) and may have a FaunaSystem (createFaunaSystem, null in the
// present). A snapshot of another era is never resumed (resume.ts decideBoot).
//
// THE AIRCRAFT is chosen at boot (aircraftChoice.ts: URL, stored preference, else the Cessna 172S); every
// subsystem receives the type's definition or presentation through its constructor. Another type (commands.setAircraft)
// is switched in place in free flight (swapAircraft: the world stays loaded and the flight carries on in the new type,
// SimPhysics.setAircraft keeping position, velocity, attitude and rates; the per-type systems are rebuilt or re-pointed,
// and nothing built at boot keeps a reference to the old type: the closures read this.livePanel, this.aircraftId and
// ctx.aircraft). During a lesson, a Career job or its placement, an R22 demonstration, behind a curtain, after a crash
// or disabling landing damage, or when the new type's chunks do not load, it is a reload, as before. Each type keeps its own resume snapshot
// (resume.ts snapshotKey).
//
// THE CAREER (docs/career.md "Integration"; src/career/CareerSystem.ts) lives where the Flight School does (present day).
// Its store is loaded before decideBoot and its boot plan (src/career/boot.ts) decides what happens to the snapshot's
// Career block, the resume parameter and the school's welcome; the CareerSystem is built after the radio, runs after
// it each frame (before the UI) on the frame's simulated time, holds the simulation while a Career page is open
// (careerHold; run= waits too), adds its block to the resume snapshot, keeps snapshots coming while a job is placed
// (even with the resume preference off), asks before Shift+R ends a job, answers the crash dialog during a job (before
// the school) and gives the radio and the traffic the airframe's identity. With no career save, or in an era without
// the school, every one of these is a no-op: the boot, the snapshots, the hold and the keys are as before.
//
// STALLS are hidden, never flown through: a scenario reset and a graphics-quality change fade to a curtain,
// hold the simulation, do the synchronous work (trim, shader compiles, terrain rebuild), render a warm-up
// frame for the interior and exterior views so every shader variant is linked, and fade back in.

import { setWorldSeed, worldSeed } from '../world/worldSeed';
import { OrographyPrefetch } from './weather/orographyPrefetch';
import { FlightRecorder, REPLAY_SPEEDS } from './replay';
import { ReplayBar } from '../ui/replayBar';
import { setOrographySource } from '../physics/weather/orography/orographyField';
import { mountainWavesOf } from '../core/weatherFields';
import { seededModel, setSnowShift, snowShiftM, terrainHeight as worldTerrainHeight } from '../world/terrain/heightfield';
import { catchmentFlow } from '../world/terrain/catchmentFlow';
import { townSite } from '../world/terrain/townMask';
import { disabled } from '../physics/damage';
import * as THREE from 'three';
import {
  createEventBus,
  SCENE_UNITS_PER_LUX,
  type CameraMode,
  type QualityLevel,
  type ScenarioId,
  type SimCommands,
  type SimContext,
  type Subsystem,
} from '../core/context';
import { applyPose } from '../core/frames';
import { createCamera, createRenderer, depthModeOf } from '../core/renderSetup';
import { defaultWeather, type WeatherSettings } from '../core/types';
import { AIRPORT } from '../core/world';
import { DEFAULT_AIRCRAFT_ID, loadAircraft, loadPresentation } from '../aircraft/registry';
import type { AircraftDefinition, AircraftPresentation } from '../aircraft/types';
import type { AircraftId } from '../core/types';
import { AudioSystem } from '../audio';
import { InputSystem, TRAINING_KEYS, keyBindingsFor } from '../input';
import { InstrumentPanel } from '../instruments';
import { prebuildPropellers } from '../physics/propulsion';
import { AircraftVisual } from '../render/aircraft/AircraftVisual';
import { CameraSystem } from '../render/cameras';
import { CloudsEffect } from '../render/clouds';
import { PostPipeline } from '../render/post';
import { SkySystem } from '../render/sky';
import { SIM_RATES, UISystem, type AutopilotLink, type KeyBinding } from '../ui';
import { AirportSystem, TOWER } from '../world/airport';
import { TerrainSystem, terrainHeight } from '../world/terrain';
import { aircraftSwitchUrl, chooseAircraft, loadCarbIcing, saveAircraftPreference, saveCarbIcing } from './aircraftChoice';
import { applyEraWeather, chooseEra, eraSwitchUrl, saveEraPreference } from './eraChoice';
import { chooseSeed, saveSeedPreference, seedSwitchUrl } from './seedChoice';
import { setStartField, startField } from './startField';
import { comChanged, navChanged, radioTuning } from '../instruments/dynamics/radios';
import { RadioSystem } from '../atc/RadioSystem';
import { TrafficSystem } from '../atc/TrafficSystem';
import { restoreWeather } from './weatherPresets';
import { deriveCloudTop } from '../core/weatherFields';
import { chooseMoonScale, saveMoonScale, sanitizeMoonScale } from './skyPrefs';
import { cockpitDprCap, loadCockpitSharpness, saveCockpitSharpness, sanitizeCockpitSharpness } from './displayPrefs';
import { era, isPresent, setEra } from '../world/era/eraState';
import { createEraEffects } from '../render/post/eraEffects';
import { createWeatherEffects, createWeatherOverlays } from '../render/weather';
import { bootCameraMode, cameraModeAllowed, safariHeadPitch, startTimeOfDay } from './safariStart';
import type { EraId } from '../world/era/types';
import { createFaunaSystem, type FaunaSystem } from '../world/fauna/FaunaSystem';
import { SceneMaterialPatches } from './cloudShadows';
import { advanceTimeOfDay } from './clock';
import { showContextLost, showCurtain, type Curtain } from './overlays';
import { isFixedPanel, type PanelView } from '../instruments/fixedPanel';
import { AirframeVisibility } from '../render/aircraft/visibility';
import { AircraftWeather } from './weather/aircraftWeather';
import { MIN_LAYER_DEPTH_M, parseParams, type SimParams } from './params';
import {
  browserStore,
  clearSnapshot,
  type FlightSnapshot,
  decideBoot,
  formatAge,
  loadResumePreference,
  loadPanelView,
  loadYokeHidden,
  savePanelView,
  saveYokeHidden,
  loadSnapshot,
  RESUME_ARM_SECONDS,
  SAVE_INTERVAL_S,
  saveResumePreference,
  saveSnapshot,
  type BootDecision,
} from './resume';
import type { Scenario } from './scenarios';
import { SimPhysics } from './SimPhysics';
import { captureSwapState } from './aircraftSwap';
import { R22Flight, isR22Demo, type R22DemoId } from './rotorcraft/flights';
import { demoScenario, demoWeather, hoverScenario } from './rotorcraft/starts';
import { RotorcraftDemoUi } from '../ui/rotorcraftDemo';
import type { StepController } from '../training/types';
import { TrainingSystem } from '../training/TrainingSystem';
import { validateTrainingBlock } from '../training/career/validate';
import {
  careerAutomation, careerBootPlan, CareerStore, CareerSystem, careerKv, chainCrashActions, validateCareerBlock, type CareerBootPlan,
} from '../career';
import { gpsTarget } from '../instruments/dynamics/navigation';

/**
 * Device-pixel-ratio cap per quality level. The 3D view renders at CSS-pixel resolution on every quality
 * (a HiDPI buffer is 2.25-4x the pixels, 27-73 ms of GPU at 2560x1440@2 on a desktop GPU); the DOM UI
 * stays sharp at the native ratio. dpr= raises the cap, scale= lowers the render scale. The 3D cockpit view alone may
 * render finer on high and ultra (the menu's 3D cockpit sharpness, src/sim/displayPrefs.ts).
 */
const DPR_CAP: Record<QualityLevel, number> = { low: 1, medium: 1, high: 1, ultra: 1 };
/** Render scale when neither scale= nor the menu slider set one. */
const DEFAULT_RENDER_SCALE: Record<QualityLevel, number> = { low: 0.75, medium: 1, high: 1, ultra: 1 };
/** PostPipeline.sunGlare outside the present day (the present keeps PostPipeline's SUN_GLARE, 3). */
const ERA_SUN_GLARE = 1.5;
/** CPU time per frame the physics may use before time acceleration gives way, ms. */
const PHYSICS_BUDGET_MS = 8;
/**
 * Longest a curtain waits for the terrain and forest around the camera to be complete before lifting anyway,
 * ms. A quality change rebuilds every tile from the root level (681 tiles on high, 3-5 s on a loaded
 * desktop); a scenario reset mostly finds its tiles resident.
 */
const CURTAIN_MAX_MS = 12_000;
/** Frames the terrain must stay converged (nothing missing, nothing building) before a curtain lifts. */
const CURTAIN_SETTLED_FRAMES = 4;
/** Frames the tree-impostor count must stay unchanged before a curtain lifts. */
const CURTAIN_TREES_STABLE_FRAMES = 20;
/** Frames rendered before the time-acceleration limit can be reported (loading, first streaming). */
const TIME_SCALE_WARMUP_FRAMES = 120;
/** Time-scale range the commands accept. */
const TIME_SCALE_MIN = 0.125;
const TIME_SCALE_MAX = 16;
/** Wall-clock budget per frame for run= fast-forwarding, ms. */
const FAST_FORWARD_BUDGET_MS = 45;
/** Give up waiting for terrain streaming before __ready after this long, ms. */
const READY_TIMEOUT_MS = 45_000;
/** LOD distance within which every terrain tile must be built before __ready, m. */
const NEAR_TERRAIN = 4000;

/** Keys the shell itself handles (listed in the UI's Controls tab together with the input bindings). */
const SHELL_BINDINGS: KeyBinding[] = [
  { keys: 'P', action: 'Pause / resume', category: 'Simulation' },
  { keys: 'Space', action: 'Radio: the calls for the station COM1 is tuned to (1-9 transmits)', category: 'Simulation' },
  { keys: 'A', action: 'Autopilot on / off (flies the heading bug, holds altitude; power is yours)', category: 'Simulation' },
  { keys: 'T / Shift+T', action: 'Autopilot altitude up / down 100 ft', category: 'Simulation' },
  { keys: 'Shift+R', action: 'Restart the scenario', category: 'Simulation' },
  { keys: 'Shift+Backspace', action: 'Repair the aircraft where it is (damage cleared; no restart)', category: 'Simulation' },
  { keys: 'Shift+P', action: 'Instant replay of the last 90 s (Space play / pause, Left / Right scrub, , . speed, C view, Esc back)', category: 'Simulation' },
  { keys: 'Shift+[ / Shift+]', action: 'Simulation rate slower / faster (0.5x to 16x)', category: 'Simulation' },
  { keys: 'H', action: 'Cabin dome light on / off', category: 'Lights' },
  { keys: 'Escape', action: 'Menu', category: 'Simulation' },
  { keys: 'F9', action: 'HUD on / off', category: 'View' },
  { keys: 'F', action: 'Aircraft checklist (opens on the list for the current phase)', category: 'View' },
  { keys: 'Shift+F', action: 'Next checklist list (while the checklist is open)', category: 'View' },
  { keys: 'F8', action: 'Frame-time readout', category: 'View' },
];

export interface SimSystems {
  sky: SkySystem;
  terrain: TerrainSystem;
  airport: AirportSystem;
  aircraft: AircraftVisual;
  cameras: CameraSystem;
  input: InputSystem;
  audio: AudioSystem;
  ui: UISystem;
  panel: InstrumentPanel;
  clouds: CloudsEffect;
  /** The era's animals (src/world/fauna); null in the present day and in eras without a roster. */
  fauna: FaunaSystem | null;
}

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/**
 * Rebuild time of a type switched in place (swapAircraft) above which the switch goes behind a curtain, ms. A type not
 * yet built this session has no measurement and always does (its shaders compile on first use).
 */
const SWAP_CURTAIN_MS = 200;

/** What an aircraft switch did (swapAircraft; __sim.swapAircraft). */
export interface AircraftSwapResult {
  /**
   * 'hot': switched in place; 'reload': the page is reloading into the type (a guard, or its chunks failed to load);
   * 'failed': the new type could not be built (the old one flies on); 'busy': another switch is under way; 'same': it
   * is the type flown.
   */
  mode: 'hot' | 'reload' | 'failed' | 'busy' | 'same';
  /** The type flown afterwards ('reload': the one being left). */
  aircraft: AircraftId;
  /** Wall time from the request to the flight going on (loading the chunks, the rebuild, any curtain), ms. */
  ms: number;
  /** Wall time of the synchronous rebuild (physics and every per-type system), ms. */
  rebuildMs: number;
  /** The switch went behind a curtain. */
  curtain: boolean;
  /** What the physics says about the switch (SimPhysics.setAircraft), e.g. a speed beyond the new type's limits. */
  notes: string[];
  /** Why it failed ('failed'), or why it reloads ('reload'). */
  reason?: string;
  /** Where the rebuild's time went, ms: the physics (build and trim), the model, the panel, the UI, the rest. */
  phases?: Record<string, number>;
}

export class Simulator {
  readonly params: SimParams;
  readonly weather: WeatherSettings;
  ctx!: SimContext;
  physics!: SimPhysics;
  post!: PostPipeline;
  /** Scene-wide material patches (cloud shadows on the sun term, floodlight pools); see cloudShadows.ts. */
  cloudShadows!: SceneMaterialPatches;
  systems!: SimSystems;
  /** Frames rendered since boot. */
  frames = 0;
  /** First error thrown by each subsystem update (the loop keeps running). */
  readonly errors: string[] = [];
  ready = false;
  /** The worker source of the mountain-wave tiles (orographyPrefetch.ts). */
  private orography!: OrographyPrefetch;

  private readonly failed = new Set<string>();
  private readonly airframeVisibility = new AirframeVisibility();
  /** The precipitation and hail at the aircraft (ctx.weatherFx.precip, .hail), before the UI and the audio. */
  private readonly aircraftWeather = new AircraftWeather();
  private lastFrame = -1;
  private fastForwardLeft = 0;
  private hiddenPaused = false;
  private readyPhase: 'boot' | 'fastForward' | 'streaming' | 'settling' | 'ready' = 'boot';
  private readyStart = 0;
  private settleFrames = 0;
  private contextLost = false;
  private fixedCamera: { pos: THREE.Vector3; look: THREE.Vector3 | null } | null = null;
  private rafId = 0;
  private lastDpr = 1;
  /** applySize() last ran for the 3D cockpit view (its sharpness setting). */
  private lastCockpit3d = false;
  /** Simulation held (dt = 0) behind a curtain, without a pause event. */
  private holding = false;
  /** Simulation held while a Flight School screen (home, briefing, debrief...) is open. */
  private schoolHold = false;
  /** Simulation held while a Career page (hub, board, dispatch...) is open; run= fast-forwarding waits too. */
  private careerHold = false;
  /** The Career (null outside the present day, or until boot has created it). */
  private career: CareerSystem | null = null;
  /** The career save, loaded before decideBoot (null outside the present day). */
  private careerStore: CareerStore | null = null;
  /** The frame's simulated time for the Career's job monitor: physics.lastAdvance, or the whole run= chunk, s. */
  private frameSimDt = 0;
  /** The Flight School (null until boot has created it). */
  training: TrainingSystem | null = null;
  private radio: RadioSystem | null = null;
  /** The circuit traffic at the generated fields (present day only, with the radio). */
  private traffic: TrafficSystem | null = null;
  demo: R22Flight | null = null;
  private demoUi: RotorcraftDemoUi | null = null;
  private schoolCopilot: StepController | null = null;
  private demoPaused = false;
  private curtainBusy = false;
  private pendingQuality: QualityLevel | null = null;
  /** Scenario reset requested while a curtain was up: run when it lifts (latest request wins). */
  private pendingReset: ScenarioId | null = null;
  /** Wall and simulated time accumulated for the achieved time scale. */
  private scaleWall = 0;
  private scaleSim = 0;
  private limitedFor = 0;
  private limitToastShown = false;
  /** Completed 1 s windows of the achieved-time-scale measurement. */
  private scaleWindows = 0;
  // Resume on reload (resume.ts).
  private readonly store = browserStore();
  /** The menu preference "Resume where I left off on reload". */
  private resumeEnabled = loadResumePreference(this.store);
  /** What boot did: resumed a snapshot, started a remembered scenario, or started normally. */
  bootDecision: BootDecision | null = null;
  /** Simulated time (physics.time) from which snapshots carry resume: true again after a restart. */
  private resumeArmAt = 0;
  /** Some simulation has run since boot (nothing is saved while loading or paused before the first frame). */
  private flown = false;
  private saveClock = 0;
  /** Snapshots written since boot (for the automation API). */
  savesWritten = 0;
  /** True once the aircraft's livery / cabin-occlusion bake is in place (part of __ready). */
  private liveryBaked: () => boolean = () => false;
  /** The type flown: chosen at boot (aircraftChoice.ts), then whatever swapAircraft switched to. */
  aircraftId: AircraftId = DEFAULT_AIRCRAFT_ID;
  /**
   * The instrument panel flown (also systems.panel once boot has finished): the closures boot hands to the Flight
   * School, the radio and the Career read it here, so they follow an aircraft switch.
   */
  private livePanel!: InstrumentPanel;
  /** An aircraft switch is under way (loading the type's chunks or rebuilding). */
  private swapping = false;
  /** Synchronous rebuild time of each type switched to or booted this session, ms (the curtain decision). */
  private readonly swapRebuildMs = new Map<AircraftId, number>();
  /** The last aircraft switch (for the automation API). */
  lastSwap: AircraftSwapResult | null = null;

  constructor(search: string = location.search) {
    this.params = parseParams(search);
    // The era first: everything built from here on (weather, physics environment, airport, terrain and its
    // workers) reads it. Its weather preset goes under the URL's weather.
    setEra(chooseEra(this.params, this.store).id);
    // Debug: the snow line moved (frozen-lake checks), before anything reads it.
    setSnowShift(this.params.snowShift ?? 0);
    // The world seed with it, before anything is built from the terrain.
    // (The replay's keys, listened for before every other module's - the UI, the radio - so that it sees them first.)
    if (typeof window !== 'undefined') window.addEventListener('keydown', this.onReplayKey, true);
    setWorldSeed(chooseSeed(this.params, this.store).seed);
    setStartField(this.params.field);
    this.weather = applyEraWeather(defaultWeather(), era().weather);
    const w = this.params.weather;
    deriveCloudTop(w, this.weather);
    // top= without a base: at least the era or default base plus the minimum layer depth.
    if (w.cloudTopM !== undefined && w.cloudBaseM === undefined) w.cloudTopM = Math.max(w.cloudTopM, this.weather.cloudBaseM + MIN_LAYER_DEPTH_M);
    Object.assign(this.weather, w);
  }

  // ------------------------------------------------------------------------------------------- boot

  async boot(): Promise<void> {
    const p = this.params;
    // The type flown, before anything aircraft-specific is built: its definition (the C172S's is in the bundle;
    // another type's is one small chunk) and, under the loading screen, its presentation.
    const { def, presentation } = await this.loadAircraft();
    const id = def.id;
    this.aircraftId = id;
    const demoId = id === 'r22' ? p.demo : null;
    let lateInput: InputSystem | null = null;
    // The UI first: its loading screen covers the page while everything else loads. It is built before the input
    // system, so the cockpit clicks reach InputSystem.hold through a late-bound closure.
    const ui = new UISystem({
      title: def.name,
      bindings: [...keyBindingsFor(def.input), ...SHELL_BINDINGS, ...TRAINING_KEYS],
      hold: (action, down, engine) => lateInput?.hold(action, down, engine),
    });
    const progress = async (f: number, label: string): Promise<void> => {
      // (Boot measurements, scripts/load-time.mjs: when each phase began, ms since the page's navigation start.)
      this.bootPhases.push({ label, at: performance.now() });
      ui.setLoadingProgress(f, label);
      await nextFrame();
    };
    await progress(0.02, 'Starting the renderer');

    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;display:block;touch-action:none;outline:none';
    canvas.tabIndex = -1;
    document.body.style.cssText = 'margin:0;overflow:hidden;background:#000';
    document.body.prepend(canvas);
    const renderer = createRenderer(canvas, { antialias: false, depth: p.depth });
    if (!renderer.capabilities.isWebGL2) throw new Error('WebGL 2 is not available');
    // Shader error checking queries the info logs, which blocks on every compile; keep it for development.
    renderer.debug.checkShaderErrors = !import.meta.env.PROD;
    const scene = new THREE.Scene();
    const camera = createCamera(window.innerWidth / Math.max(1, window.innerHeight), p.fov ?? 60);
    const aircraftRoot = new THREE.Object3D();
    aircraftRoot.name = 'aircraftRoot';
    scene.add(aircraftRoot);
    canvas.addEventListener('webglcontextlost', this.onContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored, false);

    await progress(0.06, 'Building the flight model');
    const events = createEventBus();
    // The Career's store and boot plan first (src/career/boot.ts): a snapshot's Career block survives only when it
    // belongs to the store's placed job of this type, and the plan may override resume= (null: the URL's own).
    const stored = loadSnapshot(this.store, id);
    let careerPlan: CareerBootPlan | null = null;
    if (era().world.school) {
      const cs = (this.careerStore = new CareerStore(careerKv(p.career.store), p.career.store));
      cs.load();
      const explicit = p.explicitScenario || !!p.school.lesson || !!demoId || (p.helicopterHover && !!def.rotorcraft) || p.career.open === false;
      careerPlan = careerBootPlan(cs.current, stored, id, { explicit, open: p.career.open === true, resume: p.resume, worldSeed: worldSeed() }, p.career.store);
      if (careerPlan.deleteBlock && stored) delete stored.career;
    } else if (stored) {
      // No Career in this era: a block from another era's snapshot is dropped (decideBoot refuses that snapshot anyway).
      delete stored.career;
    }
    const resumeParam = careerPlan?.resumeParam ?? p.resume;
    // Resume the last flight (a reload), or start the URL's (or the remembered) scenario.
    const decision = decideBoot(stored, { param: demoId || (p.helicopterHover && def.rotorcraft) ? false : resumeParam, explicitScenario: !!demoId || p.helicopterHover || p.explicitScenario, enabled: this.resumeEnabled, now: Date.now(), aircraft: id, era: era().id, seed: worldSeed() });
    // An era's own start (the Cretaceous safari) when the URL names no scenario and nothing is resumed.
    const eraStart = !p.explicitScenario && !demoId && !(p.helicopterHover && def.rotorcraft) ? era().world.defaultScenario : undefined;
    const startId = decision.kind === 'scenario' ? decision.scenario : (eraStart ?? p.scenario);
    // The safari's own time of day (cretaceousAnchors.ts SAFARI.tod) unless the URL sets tod=; a resumed flight's
    // snapshot weather (below) overrides it, and a failed resume restores it with weatherBefore.
    const startTod = startTimeOfDay({ scenario: startId, urlTod: p.weather.timeOfDay !== undefined, resumed: false });
    if (startTod !== null) this.weather.timeOfDay = startTod;
    const weatherBefore = { ...this.weather };
    if (decision.kind === 'resume') restoreWeather(this.weather, decision.snapshot.weather);
    // Mountain-wave tiles of the world terrain are solved in a worker (orographyPrefetch.ts), never on this thread:
    // registered before the physics samples the wind. Jobs start once the terrain module has the town site (below).
    this.orography = new OrographyPrefetch();
    setOrographySource(worldTerrainHeight, this.orography);
    const physics = new SimPhysics({ weather: this.weather, events, aircraft: def,
      ...(p.rotorcraftConfig ? { rotorcraftConfig: p.rotorcraftConfig } : {}), ...(p.forceHalfPHop ? { forceHalfPHop: true } : {}) });
    const carbIcing = loadCarbIcing(this.store);
    physics.carbIcing = carbIcing;
    // Every propeller map now, not on first use inside the frame loop (a constant-speed propeller has many).
    prebuildPropellers(def.powerplant);
    physics.autoflightOnReset = p.autoflight;
    this.physics = physics;
    this.bootDecision = decision;
    let resumed: Extract<BootDecision, { kind: 'resume' }> | null = null;
    if (decision.kind === 'resume') {
      try {
        // A Career job's payload is in the career store, never in the snapshot: staged before the restore's reset.
        const jobLoading = decision.snapshot.career !== undefined ? this.careerStore?.current?.active?.loading ?? undefined : undefined;
        if (jobLoading) physics.restore(decision.snapshot, jobLoading);
        else physics.restore(decision.snapshot);
        resumed = decision;
      } catch (e) {
        console.warn('[sim] could not resume the last flight; starting the scenario', e);
        restoreWeather(this.weather, weatherBefore);
        this.bootDecision = { kind: 'normal', reason: 'restore failed' };
      }
    }
    if (!resumed) {
      if (p.helicopterHover && def.rotorcraft && !demoId) physics.resetTo(hoverScenario(physics.env, def.rotorcraft), this.weather);
      else physics.reset(startId, this.weather);
    }
    if (resumed) {
      const snap = resumed.snapshot;
      if (p.renderScale === null) p.renderScale = snap.renderScale;
    }

    const commands: SimCommands = {
      // From the UI and keys: behind a curtain (the automation API resets directly).
      reset: (id) => this.resetBehindCurtain(id),
      repair: () => this.repairAircraft(),
      replay: () => this.startReplay(),
      setPaused: (paused) => this.setPaused(paused),
      setCameraMode: (mode) => this.setCameraMode(mode),
      setPanelView: (view) => this.setPanelView(view),
      setYokeHidden: (hidden) => this.setYokeHidden(hidden),
      setTimeScale: (s) => {
        // A lesson caps time acceleration (1x, 4x on navigation legs; section 3.10).
        const cap = this.training?.timeScaleCap ?? Number.POSITIVE_INFINITY;
        if (s > cap) {
          if (s > this.ctx.timeScale || this.ctx.timeScale > cap) this.systems?.ui.showToast(`Lesson: time acceleration limited to ${cap}x`);
          s = cap;
        }
        this.ctx.timeScale = Math.min(TIME_SCALE_MAX, Math.max(TIME_SCALE_MIN, s));
      },
      startFrom: (sc, opts) => this.startFrom(sc as Scenario, opts),
      setQuality: (q) => this.setQuality(q),
      setRenderScale: (scale) => {
        this.params.renderScale = Math.min(1, Math.max(0.5, Number.isFinite(scale) ? scale : 1));
        this.applySize();
      },
      setAircraft: (next, opts) => this.setAircraft(next, opts),
      aircraftHotSwap: () => this.hotSwapAllowed(),
      setEra: (next) => this.setEra(next),
      setSeed: (next) => this.setSeed(next),
      setCarbIcing: (on) => {
        saveCarbIcing(this.store, on);
        this.ctx.carbIcing = on;
        this.physics.carbIcing = on;
      },
      setCockpitSharpness: (v) => {
        const s = sanitizeCockpitSharpness(v);
        if (s === null) return;
        saveCockpitSharpness(this.store, s);
        this.ctx.cockpitSharpness = s;
        this.applySize();
      },
      setMoonScale: (scale) => {
        const v = sanitizeMoonScale(scale);
        if (v === null) return;
        saveMoonScale(this.store, v);
        this.ctx.moonScale = v;
      },
    };
    const ctx: SimContext = {
      renderer,
      scene,
      camera,
      aircraftRoot,
      state: physics.renderState,
      controls: physics.controls,
      weather: this.weather,
      env: physics.env,
      sky: {
        sunDir: new THREE.Vector3(0, 1, 0),
        moonDir: new THREE.Vector3(0, -1, 0),
        sunColor: new THREE.Color(0, 0, 0),
        moonColor: new THREE.Color(0, 0, 0),
        skyColor: new THREE.Color(0, 0, 0),
        hazeColor: new THREE.Color(0, 0, 0),
        hazeExtinction: 3.912 / this.weather.visibilityM,
        hazeScaleHeight: 1200,
        dayFactor: 1,
      },
      simTime: physics.time,
      paused: false,
      timeScale: 1,
      achievedTimeScale: 1,
      cameraMode: bootCameraMode(resumed && !p.camPos ? resumed.snapshot.cameraMode : p.cam),
      panelView: loadPanelView(this.store),
      yokeHidden: loadYokeHidden(this.store),
      quality: resumed ? resumed.snapshot.quality : p.quality,
      commands,
      events,
      aircraft: def,
      presentation,
      carbIcing,
      era: era().id,
      moonScale: chooseMoonScale(p, this.store),
      cockpitSharpness: loadCockpitSharpness(this.store),
      weatherFx: { flash: { x: 0, y: 0, z: 0, energy: 0 }, damage: physics.hailDamage.state },
    };
    this.ctx = ctx;
    this.applySize();
    window.addEventListener('resize', () => this.applySize());
    this.lastDpr = window.devicePixelRatio || 1;
    document.addEventListener('visibilitychange', this.onVisibility);
    // The last moment to save the flight before a reload or close.
    window.addEventListener('pagehide', () => this.onLeave());
    window.addEventListener('beforeunload', () => this.onLeave());
    applyPose(aircraftRoot, ctx.state.position, ctx.state.orientation);
    aircraftRoot.updateMatrixWorld(true);

    // Sky first (lights, shadows, environment map), then the camera at the scenario start so the
    // terrain preload streams the right area.
    await progress(0.14, 'Sky and atmosphere');
    const sky = new SkySystem();
    sky.init(ctx);
    // The tower camera stands at eye height in the glass cab (the roof overhang just shows at the top).
    const tower = { x: TOWER.north, y: TOWER.east, z: -(AIRPORT.elevation + TOWER.eyeHeight) };
    const cameras = new CameraSystem({ towerPositionNED: tower });
    cameras.init(ctx);
    // The type's eye point, size and default cockpit view; the temporal pass gets the same radius (below).
    cameras.setAircraft({
      pilotEye: { x: presentation.visual.cockpit.pilotEye[0], y: presentation.visual.cockpit.pilotEye[1], z: presentation.visual.cockpit.pilotEye[2] },
      radius: def.geometry.bounds.radius,
      fitSize: def.geometry.bounds.fitSize,
      // A safari-only head pitch (cretaceousAnchors.ts SAFARI.headPitchDeg; null today: the type's own view).
      defaultPitchDeg: (resumed ? null : safariHeadPitch(physics.scenario.id)) ?? presentation.visual.cockpit.defaultPitchDeg,
      defaultFovDeg: presentation.visual.cockpit.defaultFovDeg,
      focus: presentation.visual.cockpit.focus,
    });
    // A camera cut (cockpit <-> exterior, a reset) must not blend the old view into the new one.
    cameras.onCut = () => this.post?.resetTemporalHistory();
    if (p.camPos) this.setFixedCamera(p.camPos, p.camLook);
    this.updateCamera(0, cameras);
    sky.update(0, ctx);

    await progress(0.22, 'Aircraft');
    const aircraft = new AircraftVisual({ airframe: presentation.visual, panelDef: presentation.panel });
    aircraft.init(ctx);
    const panel = new InstrumentPanel({
      def: presentation.panel,
      systems: presentation.instrumentSystems,
      pxRect: presentation.visual.cockpit.panel.pxRect,
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
      gyrosSpunUp: ctx.state.engines.some((e) => e.running),
    });
    this.livePanel = panel;
    panel.reset(ctx.state);
    aircraft.setCompassReading(panel.instruments.readings.compass);
    aircraft.setPanelTexture(panel.texture);
    // Exact night-lighting mask: only markings, pointers, displays and lamps glow.
    aircraft.setPanelEmissiveTexture(panel.emissiveTexture);
    let liveryBaked = false;
    void aircraft.textureBake.finally(() => (liveryBaked = true));
    this.liveryBaked = () => liveryBaked;

    await progress(0.34, 'Airport and valley');
    catchmentFlow.setRunoffOverride(p.runoff);
    // 'flats' (no airport in the era): bare mode (accepted and ignored until the Flats package lands).
    const airport = new AirportSystem({ heightAt: terrainHeight, bare: era().world.airport === 'flats' });
    airport.init(ctx);

    await progress(0.42, 'Terrain (streaming tiles around the start position)');
    // An era without the valley town keeps no land-cover clearing for it.
    const terrain = new TerrainSystem({ town: era().terrain.town ? undefined : false });
    const terrainDone = terrain.init(ctx);
    // Report streaming progress while the preload runs.
    let terrainFinished = false;
    void terrainDone.finally(() => (terrainFinished = true));
    while (!terrainFinished) {
      const s = terrain.stats;
      const f = s.resident / Math.max(1, s.resident + s.inflight);
      ui.setLoadingProgress(0.42 + 0.4 * f, `Terrain: ${s.resident} tiles, ${s.inflight} building`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await terrainDone;
    // The orography worker samples the same terrain as the terrain workers (era, seed, snow shift, model, town site).
    this.orography.setup({ kind: 'setup', town: townSite(), era: era().id, seed: worldSeed(), snowShift: snowShiftM(), model: seededModel() });

    // The era's animals (none in the present day: nothing is constructed). Initialised here, before the cloud
    // shadow scan and the shader warm-up, so every mesh it will ever draw is patched and compiled.
    const fauna = createFaunaSystem(era());
    if (fauna) {
      await progress(0.83, 'Wildlife');
      await fauna.init(ctx);
    }

    await progress(0.84, 'Controls, instruments and sound');
    const input = new InputSystem({ view: cameras, profile: def.input });
    lateInput = input;
    input.init(ctx);
    // While the mouse is the yoke, a left drag must not also swing the view.
    cameras.suppressLeftDrag = () => input.isMouseYoke();
    if (!p.assists) {
      input.assists.groundSteering = false;
      input.assists.rollTrim = false;
    }
    const audio = new AudioSystem({ profile: presentation.audio });
    audio.init(ctx);
    audio.onError = (reason) => ui.showToast(reason, 12000);
    // F8 also shows where the aircraft is and the camera as a ready ?camPos/camLook query (NED m, altitude MSL), so a
    // screenshot of the readout pins the view; roll is the view's, + rolled left.
    const camAt = new THREE.Vector3();
    const camDir = new THREE.Vector3();
    const camRot = new THREE.Euler();
    const whereLines = (): string => {
      const s = ctx.state;
      const c = ctx.camera;
      c.getWorldPosition(camAt);
      c.getWorldDirection(camDir);
      camRot.setFromQuaternion(c.quaternion, 'YXZ');
      const r = Math.round;
      const deg = 180 / Math.PI;
      const [cn, ce, ca] = [-camAt.z, camAt.x, camAt.y];
      return (
        `seed ${worldSeed()}  aircraft N ${r(s.position.x)} E ${r(s.position.y)}  ${r(-s.position.z)} m MSL  hdg ${r(s.heading * deg) % 360}\n` +
        `camPos=${r(cn)},${r(ce)},${r(ca)}&camLook=${r(cn - 1000 * camDir.z)},${r(ce + 1000 * camDir.x)},${r(ca + 1000 * camDir.y)}&fov=${r(c.fov)}  roll ${r(camRot.z * deg)}`
      );
    };
    ui.fpsExtra = () => `${whereLines()}\n${audio.status()}`;
    if (p.mute) audio.setMuted(true);
    input.autopilotFlying = () => !!physics.autoflight.helicopter && physics.autoflight.engaged;
    // The STAB ASSIST sim aid (a type whose profile has one): Shift+A in the input module switches it; stab= sets it at load.
    if (physics.stabilityAssist) {
      if (p.stabilityAssist !== null) input.assists.stabilityAssist = p.stabilityAssist;
      physics.stabilityAssistOn = () => input.assists.stabilityAssist === true;
    }
    ui.autopilot = this.autopilotLink(def);

    ui.init(ctx);
    ui.setPanelSource(panel);
    ui.scenario = physics.scenario.id;
    ui.resumeOnReload = {
      get: () => this.resumeEnabled,
      set: (on) => {
        this.resumeEnabled = on;
        saveResumePreference(this.store, on);
        if (on) this.persist();
        else clearSnapshot(this.store, this.aircraftId);
      },
    };
    ui.hudEnabled = p.hud;
    if (!p.ui) ui.root.style.display = 'none';
    if (p.freeze) ui.pausedBadgeEnabled = false;
    ui.setGamepads(input.gamepads);
    // The Flight School after the UI (its screens mount on the UI's school layer) and before the loading
    // screen lifts (a training profile keeps the first-flight hints away). Not in an era without one.
    const training = !era().world.school ? null : new TrainingSystem({
      physics,
      weather: this.weather,
      // A school=1 left in the URL (a school type switch) never opens the school home over the Career's own boot
      // (a job resumed or placed, the hub): a lesson started from it would end the job unasked.
      params: careerPlan?.trainingExplicit && p.school.open === true ? { ...p.school, open: null } : p.school,
      ui,
      readings: () => this.livePanel.instruments.readings,
      pilotFlying: () => input.pilotFlying(),
      inputFlags: () => {
        const src = input.getYokeIndicator().source;
        return { kbdAssists: input.assists.groundSteering || input.assists.rollTrim, inputDevice: src };
      },
      aircraftId: () => this.aircraftId,
      startFrom: (sc, o) => this.startFrom(sc, o),
      restoreFlight: (snap, o) => this.restoreFlightBehindCurtain(snap, o),
      captureFlight: () => this.captureFlight(true),
      setHold: (on) => {
        this.schoolHold = on;
        this.lastFrame = -1;
      },
      setCameraMode: (mode) => this.setCameraMode(mode),
      audio,
      persist: () => this.persist(),
    });
    training?.init(ctx);
    this.training = training;
    // The radio (docs/atc.md) speaks through the Flight School's scheduler and captions.
    const traffic = (this.traffic = training ? new TrafficSystem({ authority: () => training.radioIdentity().authority, env: () => physics.env, homeTraffic: () => !training.active, player: () => this.career?.radioIdentity() ?? training.radioIdentity() }) : null);
    traffic?.init(ctx);
    // The tower view's binoculars: a click on an aircraft follows it.
    if (traffic) cameras.setTowerTargets(() => traffic.viewTargets(), (label) => ui.showToast(`Tower view: ${label}`));
    this.radio = training ? new RadioSystem({ training, readings: () => this.livePanel.instruments.readings, comRadios: () => this.livePanel.comRadios, cdiSelect: () => this.livePanel.cdiSelect, toast: (m) => ui.showToast(m), blocked: () => ui.modalOpen, layer: ui.schoolLayer, traffic: () => traffic?.drain() ?? [], towerReply: (c, i) => traffic?.towerReply(c, i) ?? null,
      identity: () => this.career?.radioIdentity() ?? null, destination: () => this.career?.destination() ?? null }) : null;
    this.radio?.init(ctx);
    // The Career after the radio (docs/career.md "Integration"): present day only, on the school layer, its crash
    // actions in front of the school's (chained after training.init, which set those).
    if (training && this.careerStore) {
      // The type flown, read live: an aircraft switch in free flight changes it (never during a job or its placement).
      const sim = this;
      const career = new CareerSystem({
        physics,
        weather: this.weather,
        store: this.careerStore,
        get aircraft() {
          return sim.ctx.aircraft;
        },
        layer: ui.schoolLayer,
        startFrom: (sc, o) => this.startFrom(sc, o),
        setAircraft: (next, o) => this.setAircraft(next, o),
        setSeed: (seed) => this.setSeed(seed),
        setHold: (on) => {
          this.careerHold = on;
          this.lastFrame = -1;
        },
        persist: () => void this.persist(),
        frameSimDt: () => this.frameSimDt,
        addToScene: (obj) => void scene.add(obj as THREE.Object3D),
        readings: () => this.livePanel.instruments.readings,
        toast: (t) => ui.showToast(t),
        hasPpl: () => !!training.profile()?.endorsements.some((e) => e.id === 'ppl'),
        unlock: p.school.unlock,
        inLesson: () => training.inLesson,
        authority: () => training.radioIdentity().authority,
        suggestedPilotName: () => training.profile()?.profile.studentName || null,
        confirm: (text, yes) => ui.ask(text, 'it ends as abandoned: no pay, and what is spent stays spent', [{ label: 'Abandon the job', run: yes }], 'Keep the job'),
        download: (name, text) => downloadText(name, text),
      });
      career.init(ctx);
      chainCrashActions(ui, career);
      ui.attachCareer(career.modalLink, career.menuLink);
      this.career = career;
    }
    this.schoolCopilot = physics.copilot;
    this.wireR22Demo(ui, input);
    // Input <-> UI links: mode-change toasts (mouse yoke on / off) and the control-position widget for
    // every input source, including the mouse yoke. A controller's Start button keeps the input module's
    // default (a synthetic Escape press, which the UI handles exactly as the key: menu or crash dialog).
    input.setShell({ flightViewRect: () => ui.flightViewRect(), toast: (t) => ui.showToast(t), blocksMouseFlight: (x, y, gesture) => ui.blocksMouseFlight(x, y, gesture) });
    ui.setYokeIndicator(() => input.getYokeIndicator());
    ui.assists = input.assists;

    await progress(0.9, 'Post-processing and clouds');
    const post = new PostPipeline(renderer, scene, camera);
    // The era's softer veiling glare (Deep Time inc 2 look gate): the safari flies west at dusk with the sun ~7 deg up
    // and 27 deg right of the nose, and the present day's coated-camera veil (3) whitens the volcano's side of the
    // windscreen. The present day keeps its constant.
    if (!isPresent()) post.sunGlare = ERA_SUN_GLARE;
    const clouds = new CloudsEffect(renderer);
    // The era's scene effects (the volcano's plume, WP5) go before the clouds, so the cumulus in front of them
    // occludes them. Nothing is called in the present day.
    if (!isPresent()) for (const effect of createEraEffects({ ctx, renderer, scene, camera, weather: this.weather })) post.addEffect(effect);
    // The weather's own effects (render/weather): storm cells before the clouds (the cumulus march ends at their
    // front), ground fog after them, precipitation and lightning after the temporal pass. Each effect is created
    // whether or not its weather field is set, and copies its input while the field is absent.
    const wx = { ctx, renderer, clouds, post, weather: this.weather };
    const weatherEffects = createWeatherEffects(wx);
    for (const e of weatherEffects.beforeClouds) post.addEffect(e);
    post.addEffect(clouds);
    for (const e of weatherEffects.afterClouds) post.addEffect(e);
    for (const o of createWeatherOverlays(wx)) post.addOverlay(o);
    this.post = post;
    post.setAircraftRadius(def.geometry.bounds.radius);
    post.setCabinBox(presentation.visual.cockpit.box);
    await clouds.ready;
    // Cloud shadows dim the sun term of every lit material instead of the whole pixel in the composite;
    // the apron floodlight pools also reach the aircraft exterior and the terrain grass (cloudShadows.ts).
    this.cloudShadows = new SceneMaterialPatches(clouds.shadowUniforms, airport.shared, aircraftRoot);
    clouds.compositeShadows = false;
    this.cloudShadows.scan(scene);

    this.systems = { sky, terrain, airport, aircraft, cameras, input, audio, ui, panel, clouds, fauna };
    this.wireEvents();
    window.addEventListener('keydown', this.onKey);
    // While a curtain is up nothing may be operated underneath it (the menu stays clickable otherwise).
    window.addEventListener('keydown', this.onKeyWhileCurtain, true);

    await progress(0.95, 'Compiling shaders');
    this.warmUpShaders();

    this.installAutomation();
    await progress(1, 'Ready');
    ui.hideLoading();
    const lessonResumed = !!resumed && resumed.snapshot.training !== undefined && validateTrainingBlock(resumed.snapshot.training) !== null;
    const jobResumed = !!resumed && resumed.snapshot.career !== undefined && validateCareerBlock(resumed.snapshot.career) !== null;
    if (resumed && !lessonResumed && !jobResumed) ui.showToast(`Resumed flight from ${formatAge(resumed.ageMs)} ago · Shift+R / menu: Restart scenario`, 7000);
    if (demoId) await this.startDemo(demoId, false);
    else training?.afterBoot({ resumed: resumed?.snapshot ?? null, explicitScenario: p.explicitScenario || !!careerPlan?.trainingExplicit });
    // The Career's follow-up (resume its monitor, re-place, place, or open the hub). Not awaited: a placement waits
    // for frames behind its curtain. The resume branch attaches the monitor synchronously, before any persist().
    if (this.career && careerPlan) void this.career.afterBoot({ resumed: resumed?.snapshot ?? null, plan: careerPlan }).catch((e) => this.fail('career', e));
    // career=1 is a one-shot (the Career type switch's "open the hub after the reload"): taken out of the address
    // once read, so a later F5 in this tab does not open the hub again (career=0, an explicit choice, stays).
    if (p.career.open === true) dropUrlParam('career');
    this.fastForwardLeft = p.run;
    if (p.freeze && p.run === 0) this.setPaused(true);
    this.readyPhase = p.run > 0 ? 'fastForward' : 'streaming';
    this.readyStart = performance.now();
    this.rafId = requestAnimationFrame(this.frame);
  }

  /**
   * The definition and presentation of the type this session flies (aircraftChoice.ts). A type whose chunks fail
   * to load (offline, a broken deployment) gives way to the Cessna 172S, which is part of the application.
   */
  private async loadAircraft(): Promise<{ def: AircraftDefinition; presentation: AircraftPresentation }> {
    const choice = chooseAircraft(this.params, this.store);
    try {
      const [def, presentation] = await Promise.all([loadAircraft(choice.id), loadPresentation(choice.id)]);
      return { def, presentation };
    } catch (e) {
      if (choice.id === DEFAULT_AIRCRAFT_ID) throw e;
      console.warn(`[sim] could not load the ${choice.id}; flying the ${DEFAULT_AIRCRAFT_ID}`, e);
      const [def, presentation] = await Promise.all([loadAircraft(DEFAULT_AIRCRAFT_ID), loadPresentation(DEFAULT_AIRCRAFT_ID)]);
      return { def, presentation };
    }
  }


  /**
   * The UI's autopilot link for the type `def` (status chip, menu toggle, and on a helicopter the hover-hold page). It
   * reads the physics and the controls live; rebuilt for every type (its helicopter page and hover address are the type's).
   */
  private autopilotLink(def: AircraftDefinition): AutopilotLink {
    const physics = this.physics;
    const ctx = this.ctx;
      return {
        helicopter: def.rotorcraft ? {
          hoverUrl: `?aircraft=${def.id}&hover=1&ap=1&resume=0`,
          get: () => ({ heading: ctx.controls.headingBugDeg, altitude: physics.autoflight.targetAltitude/0.3048,
            speed: physics.autoflight.autopilot.settings.airspeed/0.5144444444444445, adaptive: physics.autoflight.helicopter!.adaptive }),
          set: (key, value) => {
            const af = physics.autoflight;
            if (key === 'adaptive') af.helicopter!.adaptive = !!value;
            else if (Number.isFinite(value) && af.engaged) {
              if (key === 'heading') ctx.controls.headingBugDeg = ((Number(value)%360)+360)%360;
              if (key === 'altitude') af.autopilot.settings.altitude = Math.max(physics.state.altitudeMSL-physics.state.altitudeAGL+3, Number(value)*0.3048);
              if (key === 'speed') af.autopilot.settings.airspeed = Math.min(80, Math.max(0, Number(value)))*0.5144444444444445;
            }
          },
          status: () => physics.autoflight.helicopter!.reason || physics.autoflight.helicopter!.status,
        } : undefined,
        engaged: () => physics.autoflight.engaged,
        // KAP 140 style annunciation while holding: 'HDG 070 ALT 4500'; the scripted phases otherwise.
        mode: () => {
          const af = physics.autoflight;
          if (af.helicopter) return `${af.autopilot.settings.airspeed < 1.6 ? 'HOVER' : 'SPEED'} HDG ${Math.round(ctx.controls.headingBugDeg)} ALT ${Math.round(af.targetAltitude/0.3048)}${af.helicopter.adaptive ? ' · ADAPT' : ''}`;
          if (af.phase !== 'hold' || af.plan?.kind !== 'hold' || !af.plan.followBug) return String(af.phase);
          const bug = String(Math.round((((ctx.controls.headingBugDeg % 360) + 360) % 360)) || 360).padStart(3, '0');
          const alt = af.targetAltitude;
          return Number.isNaN(alt) ? `HDG ${bug}` : `HDG ${bug} ALT ${Math.round(alt / 0.3048 / 10) * 10}`;
        },
        toggle: () => this.toggleAutoflight(),
      };
  }

  /**
   * The R22's demonstration flights (the menu's buttons, the demo strip, the scripted pilot the input hands over
   * from): wired while the R22 is flown, taken away from any other type. The strip is built once and kept.
   */
  private wireR22Demo(ui: UISystem, input: InputSystem): void {
    if (this.aircraftId !== 'r22') {
      ui.r22Demos = undefined;
      input.scriptedPilot = null;
      return;
    }
    this.demoUi ??= new RotorcraftDemoUi(ui.root, () => input.takeControl(), (section, item) => ui.showChecklist(section, item));
    ui.r22Demos = { start: id => { void this.startDemo(id); } };
    input.scriptedPilot = {
      flying: () => !!this.demo && this.demo.outcome !== 'taken-over',
      stop: () => {
        if (!this.demo) return;
        this.demo.stop();
        this.fastForwardLeft = 0;
        if (this.demoPaused) this.setPaused(false);
        ui.showToast('You have control · hardware axes pick up when matched to the current controls', 6000);
      },
    };
  }

  /**
   * Another aircraft (SimCommands.setAircraft; the UI has asked for confirmation where it must). In free flight it
   * is switched in place (swapAircraft); with `opts.open` (the Flight School's or the Career's type switch), for the
   * type already flown, or whenever hotSwapAllowed() says no, the page reloads into it (reloadIntoAircraft).
   */
  setAircraft(id: AircraftId, opts: { open?: 'school' | 'career' } = {}): void {
    // A second choice while a switch is under way (a double click in the menu) is ignored.
    if (this.swapping) return;
    if (!opts.open && id !== this.aircraftId && this.hotSwapAllowed()) {
      void this.swapAircraft(id);
      return;
    }
    this.reloadIntoAircraft(id, opts);
  }

  /**
   * An aircraft can be switched in place now: boot has finished and nothing that a switch would break is under way (a
   * lesson in any phase, a placed Career job or one being placed, an R22 demonstration, a curtain, another switch, a
   * crash or disabling landing damage (a collapsed leg, a stopped engine: physics/damage.ts disabled), a lost WebGL
   * context). A switch already under way does not count (setAircraft ignores a second one).
   */
  hotSwapAllowed(): boolean {
    if (!this.systems || !this.physics || this.contextLost || this.curtainBusy) return false;
    if (this.demo || this.training?.inLesson) return false;
    if (this.career && (this.career.jobPlaced() || this.career.placingJob)) return false;
    return !this.physics.state.crashed && !disabled(this.physics.state.damage);
  }

  /**
   * Switch to the type `id` in place, keeping the world and the flight (docs/simulator.md "Aircraft switch"): its
   * definition and presentation are loaded lazily as boot does; then, with the simulation held, the physics takes the
   * new type at the exact state (SimPhysics.setAircraft) and every per-type system is rebuilt (rebuildForAircraft).
   * A type whose rebuild is slow (not yet built this session, or measured above SWAP_CURTAIN_MS) goes behind a short
   * curtain with a shader warm-up. Falls back to the reload when the guards say no or the chunks fail to load; a type
   * the physics cannot build leaves the old one flying (a toast says why). Afterwards the choice is stored, the address
   * becomes the one the reload would have loaded (aircraftSwitchUrl: no aircraft=, scenario=, resume=, ap=, ...) and
   * the flight is saved under the new type, so F5 resumes it there.
   */
  async swapAircraft(id: AircraftId): Promise<AircraftSwapResult> {
    const t0 = performance.now();
    const done = (r: Omit<AircraftSwapResult, 'ms'>): AircraftSwapResult => (this.lastSwap = { ...r, ms: performance.now() - t0 });
    const base = { aircraft: this.aircraftId, rebuildMs: 0, curtain: false, notes: [] as string[] };
    if (id === this.aircraftId) return done({ ...base, mode: 'same' });
    if (this.swapping) return done({ ...base, mode: 'busy' });
    if (!this.hotSwapAllowed()) {
      this.reloadIntoAircraft(id);
      return done({ ...base, mode: 'reload', reason: 'not in free flight' });
    }
    this.swapping = true;
    let loaded: { def: AircraftDefinition; presentation: AircraftPresentation };
    try {
      const [def, presentation] = await Promise.all([loadAircraft(id), loadPresentation(id)]);
      loaded = { def, presentation };
    } catch (e) {
      console.warn(`[sim] could not load the ${id} for a switch in flight; reloading into it`, e);
      this.swapping = false;
      this.reloadIntoAircraft(id);
      return done({ ...base, mode: 'reload', reason: 'chunks failed to load' });
    }
    // Something may have started while the chunks loaded (a lesson, a job, a curtain): then the reload after all.
    if (!this.hotSwapAllowed()) {
      this.swapping = false;
      this.reloadIntoAircraft(id);
      return done({ ...base, mode: 'reload', reason: 'not in free flight' });
    }
    // The flight so far under the type being left, as the reload saves it.
    this.persist();
    const { def, presentation } = loaded;
    const measured = this.swapRebuildMs.get(id);
    const curtain = measured === undefined || measured > SWAP_CURTAIN_MS;
    let notes: string[] = [];
    let error: unknown = null;
    let rebuildMs = 0;
    const phases: Record<string, number> = {};
    const work = (): void => {
      const w0 = performance.now();
      try {
        notes = this.rebuildForAircraft(def, presentation, phases);
      } catch (e) {
        error = e;
      }
      rebuildMs = performance.now() - w0;
    };
    try {
      if (curtain) await this.behindCurtain(`Switching to the ${def.shortName}`, work, true);
      else {
        // Fast: one held frame, no curtain.
        this.holding = true;
        try {
          work();
        } finally {
          this.holding = false;
          this.lastFrame = -1;
        }
      }
    } finally {
      this.swapping = false;
    }
    if (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (this.aircraftId === id) {
        // The physics took the new type but a system failed to follow: a defect, reported as a subsystem error.
        this.fail('aircraftSwap', error);
        this.systems.ui.showToast(`The switch to the ${def.shortName} did not complete (${why}); reload the page`, 12000);
      } else {
        console.warn(`[sim] could not switch to the ${id}; the ${this.aircraftId} flies on`, error);
        this.systems.ui.showToast(`Could not switch to the ${def.shortName}: ${why}`, 8000);
      }
      return done({ ...base, mode: 'failed', rebuildMs, curtain, reason: why });
    }
    this.swapRebuildMs.set(id, rebuildMs);
    saveAircraftPreference(this.store, id);
    // The address the reload would have gone to (no aircraft=, scenario=, resume=, ...): F5 resumes this flight in the
    // new type, and no old type's parameter (a hover test's ap=1) comes back with it.
    replaceUrl(aircraftSwitchUrl(location.href));
    this.persist();
    this.systems.ui.showToast([`Now flying the ${def.name}`, ...notes].join(' · '), 7000);
    return done({ aircraft: id, mode: 'hot', rebuildMs, curtain, notes, phases });
  }

  /**
   * The synchronous part of an aircraft switch (swapAircraft; the simulation is held): the physics first (it throws,
   * leaving the old type intact, when the new one cannot be built), then every system built at boot from the type:
   * the aircraft model (disposed and rebuilt, with the panel textures and the livery bake), the instrument panel, the
   * cameras' eye point, the post pipeline's radius and cabin box, the input and sound profiles, the UI (HUD, hints,
   * control widget, checklist, fixed panel, cockpit clicks, menu, key list, autopilot link), the R22 demonstrations,
   * the Flight School's copilot, the cloud-shadow and floodlight patches. No 'reset' event: the radio, the traffic and
   * the Career would take it for a new flight. Returns the physics' notes.
   */
  private rebuildForAircraft(def: AircraftDefinition, presentation: AircraftPresentation, phases: Record<string, number> = {}): string[] {
    // (Another aircraft's states have another shape: the replay ends and its recording goes.)
    this.stopReplay();
    this.recorder.clear();
    const { physics, ctx, systems: s } = this;
    let t = performance.now();
    const lap = (name: string): void => {
      const now = performance.now();
      phases[name] = Math.round(now - t);
      t = now;
    };
    prebuildPropellers(def.powerplant);
    lap('propellers');
    const notes = physics.setAircraft(def, captureSwapState(physics));
    lap('physics');
    this.aircraftId = def.id;
    ctx.aircraft = def;
    ctx.presentation = presentation;
    // The model: the fixed panel's hidden layers are given back to the old one before it goes (the frame loop hides
    // the new one again), then a new one at the same pose.
    this.airframeVisibility.setHidden(ctx.aircraftRoot, false);
    s.aircraft.dispose();
    applyPose(ctx.aircraftRoot, ctx.state.position, ctx.state.orientation);
    ctx.aircraftRoot.updateMatrixWorld(true);
    const aircraft = new AircraftVisual({ airframe: presentation.visual, panelDef: presentation.panel });
    aircraft.init(ctx);
    lap('model');
    s.panel.dispose();
    const panel = new InstrumentPanel({
      def: presentation.panel,
      systems: presentation.instrumentSystems,
      pxRect: presentation.visual.cockpit.panel.pxRect,
      anisotropy: ctx.renderer.capabilities.getMaxAnisotropy(),
      gyrosSpunUp: ctx.state.engines.some((e) => e.running),
    });
    panel.reset(ctx.state);
    aircraft.setCompassReading(panel.instruments.readings.compass);
    aircraft.setPanelTexture(panel.texture);
    aircraft.setPanelEmissiveTexture(panel.emissiveTexture);
    let liveryBaked = false;
    void aircraft.textureBake.finally(() => (liveryBaked = true));
    this.liveryBaked = () => liveryBaked;
    s.aircraft = aircraft;
    s.panel = panel;
    this.livePanel = panel;
    lap('panel');
    s.cameras.setAircraft({
      pilotEye: { x: presentation.visual.cockpit.pilotEye[0], y: presentation.visual.cockpit.pilotEye[1], z: presentation.visual.cockpit.pilotEye[2] },
      radius: def.geometry.bounds.radius,
      fitSize: def.geometry.bounds.fitSize,
      defaultPitchDeg: presentation.visual.cockpit.defaultPitchDeg,
      defaultFovDeg: presentation.visual.cockpit.defaultFovDeg,
      focus: presentation.visual.cockpit.focus,
    });
    this.post.setAircraftRadius(def.geometry.bounds.radius);
    this.post.setCabinBox(presentation.visual.cockpit.box);
    // Input and sound: the same instances (the closures handed out at boot stay good), the new type's profiles.
    s.input.setProfile(def.input);
    if (physics.stabilityAssist) physics.stabilityAssistOn = () => s.input.assists.stabilityAssist === true;
    s.audio.setProfile(presentation.audio);
    // The UI reads the R22 demonstrations and the autopilot link when it rebuilds its menu.
    this.wireR22Demo(s.ui, s.input);
    s.ui.autopilot = this.autopilotLink(def);
    s.ui.changeAircraft([...keyBindingsFor(def.input), ...SHELL_BINDINGS, ...TRAINING_KEYS]);
    s.ui.setPanelSource(panel);
    lap('input, sound and UI');
    this.training?.aircraftChanged();
    this.cloudShadows.setAircraft(ctx.aircraftRoot);
    this.cloudShadows.scan(ctx.scene);
    aircraft.update(0, ctx);
    this.post.resetTemporalHistory();
    this.post.snapExposure();
    this.lastFrame = -1;
    lap('rest');
    return notes;
  }

  /**
   * Another aircraft by a reload (setAircraft's fallback; the UI has asked for confirmation): the flight is saved
   * under this type's key, the choice stored, and the page reloaded without the parameters that would undo it.
   */
  private reloadIntoAircraft(id: AircraftId, opts: { open?: 'school' | 'career' } = {}): void {
    this.persist();
    this.careerStore?.flush();
    saveAircraftPreference(this.store, id);
    location.replace(aircraftSwitchUrl(location.href, opts));
  }

  /**
   * Another era (SimCommands.setEra; the UI has asked for confirmation): the flight is saved, the choice stored,
   * and the page reloaded without the parameters that would undo it. The new world then starts its default
   * scenario; this flight is not resumed there (decideBoot refuses a snapshot of another era).
   */
  setEra(id: EraId): void {
    this.persist();
    this.careerStore?.flush();
    saveEraPreference(this.store, id);
    location.replace(eraSwitchUrl(location.href));
  }

  /**
   * Another world seed (SimCommands.setSeed; the UI has asked for confirmation): the flight is saved, the choice
   * stored, and the page reloaded without the parameters that would undo it. This flight is not resumed in the new
   * world (decideBoot refuses a snapshot of another seed).
   */
  setSeed(seed: number): void {
    this.persist();
    this.careerStore?.flush();
    saveSeedPreference(this.store, seed);
    location.replace(seedSwitchUrl(location.href));
  }

  /**
   * Compile and link every shader variant the views need, so no camera switch stalls later. For the cockpit
   * and an exterior view (the aircraft shows different parts in each): renderer.compile() over the whole
   * scene (all visible objects, not just those in the frustum) with an HDR render target bound, as the post
   * pipeline renders it (the program key depends on the output colour space), then one real frame through
   * the post chain for the shadow-depth and full-screen programs (the exterior one without frustum culling,
   * so every caster reaches the shadow cascades; every post effect rendered, active or not). Finally every
   * program is linked now (three otherwise finishes the link at first use, in the middle of a frame).
   */
  private warmUpShaders(): void {
    const { ctx, systems: s } = this;
    const { renderer, camera: cam } = ctx;
    const t0 = performance.now();
    const saved = { pos: cam.position.clone(), quat: cam.quaternion.clone(), fov: cam.fov, mode: ctx.cameraMode };
    const probeTarget = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
    const prevTarget = renderer.getRenderTarget();
    const aircraftPos = new THREE.Vector3().setFromMatrixPosition(ctx.aircraftRoot.matrixWorld);
    try {
      for (const mode of ['cockpit', 'chase'] as const) {
        ctx.cameraMode = mode;
        s.aircraft.update(0, ctx);
        if (mode !== 'cockpit') {
          // 25 m behind and 6 m above the aircraft (three: x east, y up, z south), looking at it.
          const back = new THREE.Vector3(0, 0, 1).applyQuaternion(ctx.aircraftRoot.quaternion);
          back.y = 0;
          if (back.lengthSq() < 1e-6) back.set(0, 0, 1);
          cam.position.copy(aircraftPos).addScaledVector(back.normalize(), 25);
          cam.position.y += 6;
          cam.lookAt(aircraftPos);
        }
        cam.updateMatrixWorld();
        renderer.setRenderTarget(probeTarget);
        renderer.compile(ctx.scene, cam);
        renderer.setRenderTarget(prevTarget);
        // The shadow pass creates its depth-material variants only for objects inside a cascade: for the
        // exterior frame, draw everything once without frustum culling so none is left for later.
        const unculled: THREE.Object3D[] = [];
        if (mode !== 'cockpit') {
          ctx.scene.traverse((o) => {
            if (o.frustumCulled && (o as THREE.Mesh).isMesh) {
              o.frustumCulled = false;
              unculled.push(o);
            }
          });
        }
        try {
          this.post.render(ctx, 0, true);
        } finally {
          for (const o of unculled) o.frustumCulled = true;
        }
      }
    } catch (e) {
      console.warn('[sim] shader warm-up failed', e);
    } finally {
      renderer.setRenderTarget(prevTarget);
      probeTarget.dispose();
      ctx.cameraMode = saved.mode;
      s.aircraft.update(0, ctx);
      cam.position.copy(saved.pos);
      cam.quaternion.copy(saved.quat);
      cam.fov = saved.fov;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
    }
    // Finish every link now (blocks until the driver is done; behind the loading screen or a curtain).
    for (const program of renderer.info.programs ?? []) {
      try {
        (program as unknown as { getUniforms?: () => unknown }).getUniforms?.();
      } catch {
        /* a failed program reports itself when used */
      }
    }
    this.post.snapExposure();
    this.warmUpMs = performance.now() - t0;
  }

  /** Time the last shader warm-up took, ms (reported through __sim for profiling). */
  warmUpMs = 0;
  /** The last 90 s of the flight as drawn (sim/replay.ts), and the replay running now (null: none). */
  readonly recorder = new FlightRecorder();
  private replay: { t: number; speed: number; playing: boolean; camera: CameraMode } | null = null;
  private replayBar: ReplayBar | null = null;
  /** Recording stops this long after a crash (simulation time, s): the wreck at rest would push the crash out of the ring. */
  private recordUntil = Infinity;
  /** When each boot phase began (its loading-screen label), ms since navigation start; the last entry is 'Ready'. */
  readonly bootPhases: { label: string; at: number }[] = [];

  private wireEvents(): void {
    const { ctx, systems } = this;
    ctx.events.on('reset', () => {
      // A new flight: the replay ends and its recording goes.
      this.stopReplay();
      this.recorder.clear();
      this.recordUntil = Infinity;
      systems.panel.reset(ctx.state);
      this.post.snapExposure();
    });
    ctx.events.on('crash', () => (this.recordUntil = this.physics.time + 3));
    // The pilot "sets the altimeter from the ATIS" when the weather changes.
    ctx.events.on('weatherChanged', () => {
      ctx.controls.kollsmanHpa = ctx.weather.qnhHpa;
    });
  }

  // --------------------------------------------------------------------------------------- commands

  resetScenario(id: ScenarioId): void {
    this.clearDemo();
    this.physics.reset(id, this.weather);
    this.ctx.simTime = this.physics.time;
    // A deliberate restart: a reload now starts this scenario again instead of resuming the old flight,
    // until the new flight has run for a few seconds.
    this.resumeArmAt = this.physics.time + RESUME_ARM_SECONDS;
    this.persist(true);
    this.ctx.events.emit('reset', { scenario: id });
  }

  /** Start a fresh flight using the same pilot, loading, placement and weather as the integration tests. */
  async startDemo(id: R22DemoId, curtain = true): Promise<void> {
    if (this.aircraftId !== 'r22' || !isR22Demo(id)) return;
    this.training?.end();
    const work = (): void => {
      this.clearDemo();
      restoreWeather(this.weather, demoWeather());
      const sc = demoScenario(id, this.physics.env);
      this.physics.resetTo(sc, this.weather);
      this.demo = new R22Flight(id, this.physics.state, this.ctx.controls);
      this.physics.copilot = this.demo;
      this.physics.stepHold = () => !!this.demo && !this.demo.flying && this.demo.outcome !== 'taken-over';
      this.demoPaused = false;
      this.fastForwardLeft = 0;
      this.ctx.simTime = this.physics.time;
      this.ctx.events.emit('reset', { scenario: sc.id });
      this.ctx.events.emit('weatherChanged', {});
      this.demoUi?.show(this.demo, this.params.demoTrace);
      this.setPaused(false);
    };
    if (curtain) await this.curtained('Loading R22 demonstration', work);
    else work();
  }

  private clearDemo(): void {
    if (!this.demo) return;
    this.demo.stop();
    this.demo = null;
    this.demoPaused = false;
    this.physics.copilot = this.schoolCopilot;
    this.physics.stepHold = null;
    this.demoUi?.hide();
    this.systems.ui.demoFlying = false;
  }

  private finishDemo(): void {
    const demo = this.demo;
    if (demo && !demo.flying && demo.outcome !== 'taken-over' && !this.demoPaused) {
      this.demoPaused = true;
      this.fastForwardLeft = 0;
      this.setPaused(true);
    }
  }

  /**
   * Snapshots are written (resume=0 and the menu preference turn them off; resume=1 forces them on). A placed Career
   * job keeps them coming with the preference off, so a reload never loses it (resume=0 still wins).
   */
  private get saving(): boolean {
    return this.params.resume === true || (this.params.resume === null && (this.resumeEnabled || !!this.career?.jobPlaced()));
  }

  /** The page is going (pagehide, beforeunload): the flight and the career save, now. */
  private onLeave(): void {
    this.persist();
    this.careerStore?.flush();
  }

  /**
   * Save the flight for a reload (every SAVE_INTERVAL_S while flying, and on pagehide / beforeunload / tab
   * hidden). Not while loading, before the first simulated frame, or behind a curtain (mid-reset, mid quality
   * change) unless `force` (the restart itself, which records the new scenario with resume: false).
   */
  persist(force = false): boolean {
    if (this.demo || !this.saving || !this.physics || !this.ctx || this.contextLost) return false;
    if (!force && (!this.flown || !this.systems || this.holding || this.curtainBusy)) return false;
    let ok = false;
    try {
      const snap = this.captureFlight(this.physics.time >= this.resumeArmAt);
      // Schema 2: a lesson in flight rides along, so a reload resumes it at the start of the current step.
      const block = this.training?.resumeBlock() ?? null;
      if (block) snap.training = block;
      // The Career's placed job (src/career/CareerSystem.ts resumeBlock: a 'local' store, this type, watched).
      const job = this.career?.resumeBlock() ?? null;
      if (job) snap.career = job;
      ok = saveSnapshot(this.store, snap, this.aircraftId);
    } catch (e) {
      console.warn('[sim] could not save the flight for resume', e);
    }
    if (ok) this.savesWritten++;
    return ok;
  }

  /** The flight as a resume snapshot (also a lesson checkpoint's flight part). */
  captureFlight(resume: boolean): FlightSnapshot {
    const snap = this.physics.captureSnapshot({
      weather: this.weather,
      cameraMode: this.ctx.cameraMode,
      quality: this.ctx.quality,
      renderScale: this.params.renderScale,
      resume,
    });
    // Only outside the present day: present snapshots stay exactly as they were.
    if (!isPresent()) snap.era = era().id;
    if (worldSeed() !== 0) snap.seed = worldSeed();
    const field = startField();
    if (field) snap.field = field.code;
    if (comChanged(1)) snap.com1 = [...radioTuning().com1];
    if (comChanged(2)) snap.com2 = [...radioTuning().com2];
    if (navChanged(1)) snap.nav1 = [...radioTuning().nav1];
    if (navChanged(2)) snap.nav2 = [...radioTuning().nav2];
    if (radioTuning().mic === 2) snap.mic = 2;
    if (radioTuning().cdi === 2) snap.cdi = 2;
    return snap;
  }

  /**
   * A Flight School start (SimCommands.startFrom): behind the curtain, physics.resetTo(sc), the 'reset' event
   * with the lesson id. Resolves once the curtain has lifted (or at once before boot finished). Unlike a
   * scenario restart it leaves resume armed: a reload mid-lesson resumes the lesson.
   */
  async startFrom(sc: Scenario, opts: { lessonId: string; label: string }): Promise<void> {
    this.clearDemo();
    const work = (): void => {
      this.physics.resetTo(sc, this.weather);
      this.ctx.simTime = this.physics.time;
      this.ctx.events.emit('reset', { scenario: sc.id, lessonId: opts.lessonId });
    };
    await this.curtained(opts.label, work);
  }

  /** A lesson checkpoint restore ("try again from the start of this phase"), behind the curtain. */
  private async restoreFlightBehindCurtain(snap: FlightSnapshot, opts: { lessonId: string; label: string }): Promise<void> {
    await this.curtained(opts.label, () => {
      restoreWeather(this.weather, snap.weather);
      this.physics.restore(snap);
      this.ctx.simTime = this.physics.time;
      this.ctx.events.emit('reset', { scenario: snap.scenario, lessonId: opts.lessonId });
      this.ctx.events.emit('weatherChanged', {});
    });
  }

  /** Run `work` behind a curtain once any curtain already up has lifted (directly before boot is complete). */
  private async curtained(text: string, work: () => void): Promise<void> {
    if (!this.systems) {
      work();
      return;
    }
    while (this.curtainBusy) await nextFrame();
    await this.behindCurtain(text, work);
  }

  /**
   * Reset for the pilot (menu, Shift+R): fade out, reset (the trim solve takes 0.1-0.4 s), hold the
   * simulation while the terrain around the new position streams in, then fade back in.
   */
  resetBehindCurtain(id: ScenarioId): void {
    if (this.curtainBusy) {
      // Queued, like a quality change: it runs as soon as the current curtain lifts.
      this.pendingReset = id;
      return;
    }
    if (!this.systems) {
      this.resetScenario(id);
      return;
    }
    void this.behindCurtain('Loading scenario', () => this.resetScenario(id));
  }

  /** Run `work` hidden behind a curtain with the simulation held; lift it once the view is ready. */
  private async behindCurtain(text: string, work: () => void, warmUp = false): Promise<void> {
    this.curtainBusy = true;
    const automated = !this.params.ui;
    let curtain: Curtain | null = null;
    if (this.reuseCurtain) {
      curtain = this.reuseCurtain;
      curtain.setText(text);
    } else if (!automated) curtain = showCurtain(text);
    this.reuseCurtain = null;
    this.curtain = curtain;
    this.holding = true;
    try {
      if (curtain) await curtain.shown;
      work();
      // Let the subsystems apply the change for a couple of frames (terrain rebuild, quality polls).
      await nextFrame();
      await nextFrame();
      if (warmUp) this.warmUpShaders();
      await this.waitForScenery(CURTAIN_MAX_MS);
      this.post.snapExposure();
    } catch (e) {
      console.warn('[sim] curtain work failed', e);
    } finally {
      this.holding = false;
      this.lastFrame = -1;
      this.curtainBusy = false;
      this.curtain = null;
    }
    // Requests made while it was up: the reset first, then the quality (each behind its own curtain; the
    // current one stays up in between, so the view does not flash).
    const r = this.pendingReset;
    const q = this.pendingQuality;
    this.pendingReset = null;
    this.pendingQuality = null;
    const more = r !== null || (q !== null && q !== this.ctx.quality);
    if (more && curtain) {
      // Hand the open curtain to the next job instead of fading it out and in again.
      this.reuseCurtain = curtain;
    } else curtain?.close();
    if (r !== null) this.resetBehindCurtain(r);
    if (q && q !== this.ctx.quality) this.setQuality(q);
  }

  /** The curtain on screen (null when none or automated). */
  private curtain: Curtain | null = null;
  /** An already opaque curtain the next behindCurtain() takes over. */
  private reuseCurtain: Curtain | null = null;

  /**
   * Hold (behind a curtain) until the scenery the camera sees is complete: every terrain tile the view
   * selects at its target LOD built and in place for a few frames, and the forest impostor lists rebuilt
   * (their count stops changing). A quality change starts again from the root tiles, so a test on the
   * nearest missing tile alone passes at once with only root tiles in (the 'near-empty terrain' curtain lift).
   */
  private async waitForScenery(maxMs: number): Promise<void> {
    const t0 = performance.now();
    const terrain = this.systems.terrain;
    let settled = 0;
    let lastTrees = -1;
    let treesStable = 0;
    while (performance.now() - t0 < maxMs) {
      await nextFrame();
      const st = terrain.stats;
      settled = st.inflight === 0 && st.nearestMissing === Infinity ? settled + 1 : 0;
      treesStable = st.impostors === lastTrees ? treesStable + 1 : 0;
      lastTrees = st.impostors;
      if (settled >= CURTAIN_SETTLED_FRAMES && treesStable >= CURTAIN_TREES_STABLE_FRAMES) return;
    }
    const st = terrain.stats;
    console.warn(`[sim] curtain lifted after ${maxMs} ms with ${st.inflight} terrain tiles building (nearest missing ${Math.round(st.nearestMissing)} m)`);
  }

  private readonly onKeyWhileCurtain = (e: KeyboardEvent): void => {
    if (!this.curtainBusy || !this.curtain) return;
    // Key-downs only: releases must still reach the input module, or a held key would stick.
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  setPaused(paused: boolean): void {
    if (this.ctx.paused === paused) return;
    this.ctx.paused = paused;
    this.ctx.events.emit('paused', { paused });
  }

  setPanelView(view: PanelView): void {
    this.ctx.panelView = view;
    savePanelView(this.store, view);
    this.setCameraMode('cockpit');
    this.systems?.ui.refreshPanel();
    this.post?.resetTemporalHistory();
  }

  setYokeHidden(hidden: boolean): void {
    this.ctx.yokeHidden = hidden;
    saveYokeHidden(this.store, hidden);
    this.systems?.ui.showToast(hidden ? 'Yokes hidden (Shift+H to show them)' : 'Yokes shown');
  }

  setCameraMode(mode: CameraMode): void {
    // The tower camera stands in the airport's tower: not in an era without one (the Cretaceous Flats).
    if (!cameraModeAllowed(mode)) return;
    this.fixedCamera = null;
    if (this.ctx.cameraMode === mode) return;
    this.ctx.cameraMode = mode;
    this.ctx.events.emit('cameraMode', { mode });
  }

  /**
   * Change the graphics quality behind a curtain with the simulation held: the change recompiles ~50
   * programs and rebuilds the terrain (0.5-1.6 s of blocked frames), which must not happen mid-flight
   * with the aircraft still flying.
   */
  setQuality(q: QualityLevel): void {
    if (this.ctx.quality === q) return;
    if (this.curtainBusy) {
      this.pendingQuality = q;
      return;
    }
    if (!this.systems) {
      this.applyQuality(q);
      return;
    }
    void this.behindCurtain('Applying graphics settings', () => this.applyQuality(q), true);
  }

  private applyQuality(q: QualityLevel): void {
    this.ctx.quality = q;
    this.applySize();
    this.ctx.events.emit('qualityChanged', { quality: q });
  }

  /** Fix the camera at an NED position (alt MSL) looking at another point (null: keep the direction). */
  setFixedCamera(pos: [number, number, number], look: [number, number, number] | null): void {
    // A free camera is not the cockpit view: leave it so the cabin lamps stop setting the eye's adaptation
    // (an era without a tower boots ?camPos in the cockpit, and the lamps then rendered the night sky black).
    if (this.ctx.cameraMode === 'cockpit') this.setCameraMode('chase');
    this.fixedCamera = {
      pos: new THREE.Vector3(pos[1], pos[2], -pos[0]),
      look: look ? new THREE.Vector3(look[1], look[2], -look[0]) : null,
    };
  }

  /** The 3D cockpit view is on screen (not an external camera, not the fixed panel): its sharpness setting applies. */
  private cockpit3d(): boolean {
    return this.ctx.cameraMode === 'cockpit' && !isFixedPanel(this.ctx) && !this.fixedCamera;
  }

  private applySize(): void {
    const { renderer, camera, quality } = this.ctx;
    // The 3D cockpit may render above CSS resolution (src/sim/displayPrefs.ts); dpr= in the URL overrides everything.
    this.lastCockpit3d = this.cockpit3d();
    const cockpitCap = this.lastCockpit3d ? cockpitDprCap(this.ctx.cockpitSharpness ?? 'auto', quality) : 1;
    const cap = this.params.dprCap ?? Math.max(DPR_CAP[quality], cockpitCap);
    const scale = this.params.renderScale ?? DEFAULT_RENDER_SCALE[quality];
    this.ctx.renderScale = scale;
    const ratio = Math.min(window.devicePixelRatio || 1, cap) * scale;
    if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camera.updateProjectionMatrix();
  }

  /**
   * Re-apply the size when the device pixel ratio changes without a resize event (window dragged to a
   * monitor with another scale, OS or browser zoom). Polled once per frame (a property read): resolution
   * media-query change events do not fire for every kind of change. A synthetic resize lets DOM overlays
   * re-derive their own ratio.
   */
  private checkPixelRatio(): void {
    const dpr = window.devicePixelRatio || 1;
    // Into or out of the 3D cockpit view (any path: camera keys, menu, fixed panel, a lesson): its own resolution.
    // The view change cuts the camera and the temporal history anyway, so the render-target reallocation is not seen.
    if (this.cockpit3d() !== this.lastCockpit3d && dpr === this.lastDpr) {
      this.applySize();
      return;
    }
    if (dpr === this.lastDpr) return;
    this.lastDpr = dpr;
    this.applySize();
    window.dispatchEvent(new Event('resize'));
  }

  private readonly onVisibility = (): void => {
    if (document.hidden) {
      this.persist();
      if (!this.ctx.paused) {
        this.hiddenPaused = true;
        this.setPaused(true);
      }
    } else if (this.hiddenPaused) {
      this.hiddenPaused = false;
      this.setPaused(false);
      this.lastFrame = -1;
    }
  };

  private readonly onContextLost = (e: Event): void => {
    e.preventDefault();
    if (this.contextLost) return;
    this.contextLost = true;
    // Stop the loop altogether (nothing can render; read-backs would only report errors). The audio module
    // silences itself on the same event.
    cancelAnimationFrame(this.rafId);
    if (this.ctx) this.setPaused(true);
    showContextLost();
  };

  /**
   * The GPU is back, but every texture, render target and baked resource (LUTs, livery, terrain maps) is
   * gone: reload the page with the same parameters rather than run half-restored.
   */
  private readonly onContextRestored = (): void => {
    console.warn('[sim] WebGL context restored: reloading');
    // The reload resumes the flight (the snapshot from the moment the context was lost stands).
    location.reload();
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement)) return;
    // A lesson owns Enter, Shift+Enter, R, [, Tab and Shift+R while it runs (section 5.9).
    if (this.training?.handleKey(e)) {
      e.preventDefault();
      return;
    }
    if (e.code === 'KeyP' && !e.shiftKey) {
      if (this.demo && this.demoPaused && this.demo.outcome !== 'taken-over') this.systems.input.takeControl();
      else this.setPaused(!this.ctx.paused);
    } else if (e.code === 'KeyA' && !e.shiftKey) {
      this.toggleAutoflight();
    } else if (e.code === 'KeyR' && e.shiftKey) {
      // A Career job in progress: "Abandon the job?" first (the restart runs on yes).
      const id = this.physics.scenario.id;
      if (!this.career?.confirmReset(() => this.resetBehindCurtain(id))) this.resetBehindCurtain(id);
    } else if (e.code === 'KeyP' && e.shiftKey) {
      this.startReplay();
    } else if (e.code === 'Backspace' && e.shiftKey) {
      e.preventDefault();
      this.repairAircraft();
    } else if (e.code === 'KeyT') {
      const af = this.physics.autoflight;
      const target = af.adjustAltitude((e.shiftKey ? -100 : 100) * 0.3048);
      this.systems.ui.showToast(Number.isNaN(target) ? 'Autopilot altitude: engage the autopilot (A) first' : `Autopilot altitude ${Math.round(target / 0.3048)} ft`);
    } else if ((e.code === 'BracketLeft' || e.code === 'BracketRight') && e.shiftKey) {
      const rates = SIM_RATES;
      const now = this.ctx.timeScale;
      let i = rates.findIndex((r) => r >= now - 1e-6);
      if (i < 0) i = rates.length - 1;
      if (e.code === 'BracketRight') i = rates[i] > now + 1e-6 ? i : Math.min(rates.length - 1, i + 1);
      else i = Math.max(0, i - 1);
      this.ctx.commands.setTimeScale(rates[i]);
      this.systems.ui.showToast(`Simulation rate ${rates[i]}x`);
    } else if (e.code === 'KeyH' && !e.shiftKey) {
      const l = this.ctx.controls.lights;
      l.dome = !l.dome;
      this.systems.ui.showToast(l.dome ? 'Dome light on' : 'Dome light off');
    } else return;
    e.preventDefault();
  };

  /** The heading bug sits on the DG card: tell the autoflight how far the card is from true heading. */
  private updateDgOffset(): void {
    const dg = this.systems.panel.instruments.readings.headingDeg;
    if (!Number.isFinite(dg)) return;
    const d = (dg * Math.PI) / 180 - this.physics.state.heading;
    this.physics.autoflight.dgOffset = Math.atan2(Math.sin(d), Math.cos(d));
  }

  /**
   * Instant replay (Shift+P, the menu, the crash dialog's Replay; SimCommands.replay): the last 90 s as drawn, played
   * back from 20 s before now with the simulation held. Nothing of the flight changes: stopReplay() puts the present
   * state back on screen. Not in a demonstration. False when there is nothing recorded yet.
   */
  startReplay(): boolean {
    const ui = this.systems.ui;
    if (this.replay) return true;
    if (this.demo) return false;
    const rec = this.recorder;
    if (rec.duration < 1) {
      ui.showToast('Replay: nothing recorded yet');
      return false;
    }
    if (ui.menuOpen) ui.closeMenu();
    this.replayBar ??= new ReplayBar(ui.root, REPLAY_SPEEDS, {
      toggle: () => this.replayToggle(),
      seek: (f) => this.replaySeek(rec.start + f * rec.duration),
      setSpeed: (v) => { if (this.replay) this.replay.speed = v; },
      exit: () => this.stopReplay(),
    });
    this.replay = { t: Math.max(rec.start, rec.end - 20), speed: 1, playing: true, camera: this.ctx.cameraMode };
    // From outside by default (C changes the view; the view flown with comes back afterwards).
    if (this.ctx.cameraMode === 'cockpit') this.setCameraMode('chase');
    this.replayBar.show(true);
    return true;
  }

  /** End the replay: the flight's present state back on screen, the view as it was, the simulation as it stood. */
  stopReplay(): void {
    const r = this.replay;
    if (!r) return;
    this.replay = null;
    this.replayBar?.show(false);
    this.physics.refreshRenderState();
    if (this.ctx.cameraMode !== r.camera) this.setCameraMode(r.camera);
    this.lastFrame = -1;
    this.systems.ui.replayEnded(this.physics.state.crashed);
  }

  private replayToggle(): void {
    const r = this.replay;
    if (!r) return;
    // (Play at the end starts over from the beginning of what the bar shows.)
    if (!r.playing && r.t >= this.recorder.end - 0.05) r.t = Math.max(this.recorder.start, this.recorder.end - 20);
    r.playing = !r.playing;
  }

  private replaySeek(t: number): void {
    if (this.replay) this.replay.t = Math.min(this.recorder.end, Math.max(this.recorder.start, t));
  }

  /** One frame of the replay: its time moved on, the recorded state there written over the drawn state. */
  private stepReplay(r: NonNullable<Simulator['replay']>, wallDt: number): void {
    const rec = this.recorder;
    if (r.playing) {
      r.t += wallDt * r.speed;
      if (r.t >= rec.end) {
        r.t = rec.end;
        r.playing = false;
      }
    }
    r.t = Math.max(rec.start, r.t);
    rec.sample(r.t, this.physics.renderState);
    this.replayBar?.update({ time: r.t - rec.start, duration: rec.duration, playing: r.playing, speed: r.speed });
  }

  /**
   * Keys while a replay runs, before the flight controls and the shell see them: Space play / pause, Left / Right
   * 2 s (10 s with Shift), , and . the speed, Escape or Shift+P back to the flight. The view keys (C, Shift+C, the
   * look keys) and F8 / F9 pass; every other key is swallowed, so nothing moves a control of the held flight.
   * Listening from the constructor on, ahead of every other module's capture listener; idle without a replay.
   */
  private readonly onReplayKey = (e: KeyboardEvent): void => {
    const r = this.replay;
    if (!r || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyC' || e.code === 'KeyV' || e.code === 'Backquote' || e.code === 'F8' || e.code === 'F9' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.code === 'Escape' || (e.code === 'KeyP' && e.shiftKey)) this.stopReplay();
    else if (e.code === 'Space' || e.code === 'KeyP') { if (!e.repeat) this.replayToggle(); }
    else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') this.replaySeek(r.t + (e.code === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 2));
    else if (e.code === 'Comma' || e.code === 'Period') {
      const i = REPLAY_SPEEDS.indexOf(r.speed as (typeof REPLAY_SPEEDS)[number]);
      r.speed = REPLAY_SPEEDS[Math.min(REPLAY_SPEEDS.length - 1, Math.max(0, i + (e.code === 'Comma' ? -1 : 1)))];
    }
  };

  /**
   * Repair the aircraft in place (Shift+Backspace, the menu's Repair button, SimCommands.repair): damage cleared without
   * restarting the scenario (SimPhysics.repair). Not after a crash (the dialog restarts), not in a lesson (its
   * checkpoints do that). A Career job keeps its damage report: the repair is still charged at settlement.
   */
  repairAircraft(): boolean {
    const ui = this.systems.ui;
    if (this.physics.state.crashed) return false;
    if (this.demo || this.training?.inLesson) {
      ui.showToast('Repair is not available in a lesson');
      return false;
    }
    const done = this.physics.repair();
    if (!done) {
      ui.showToast('Nothing to repair');
      return false;
    }
    ui.showToast(done === 'ground' ? 'Aircraft repaired: back on its wheels, parking brake set' : 'Aircraft repaired');
    return true;
  }

  /** The A key and the UI's autopilot button: hold what the aircraft is doing now, or let go. */
  toggleAutoflight(): void {
    const on = !this.physics.autoflight.engaged;
    if (on && this.training && !this.training.autopilotAllowed) {
      this.systems.ui.showToast('Not in this exercise');
      return;
    }
    this.updateDgOffset();
    this.physics.setAutoflight(on);
    const phase = this.physics.autoflight.phase;
    // On the ground there is nothing to hold ('parked'): say so instead of pretending to fly.
    if (on && phase === 'parked') {
      this.physics.setAutoflight(false);
      this.systems.ui.showToast('Autopilot: available once airborne');
      return;
    }
    if (on && !this.physics.autoflight.engaged) {
      this.systems.ui.showToast(this.physics.autoflight.helicopter?.reason || 'Autopilot unavailable'); return;
    }
    const alt = this.physics.autoflight.targetAltitude;
    this.systems.ui.showToast(on ? (Number.isNaN(alt) ? 'Autopilot engaged' : `Autopilot engaged: HDG bug, ALT ${Math.round(alt / 0.3048)} ft`) : 'Autopilot disengaged');
  }

  // ------------------------------------------------------------------------------------ frame loop

  private readonly frame = (now: number): void => {
    if (this.contextLost) return;
    this.rafId = requestAnimationFrame(this.frame);
    const wallDt = this.lastFrame < 0 ? 0 : Math.min(0.25, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const { ctx, systems: s, physics } = this;
    this.checkPixelRatio();

    // Simulated time requested this frame (0 while paused or held behind a curtain).
    // An ask() card (the Career's "Abandon the job?") takes the keys and the mouse flight: held while it is up.
    // An instant replay holds the simulation too: only what is drawn follows the recording (stepReplay below).
    const replay = this.replay;
    const flightHeld = ctx.paused || this.holding || this.schoolHold || this.careerHold || s.ui.askOpen;
    const held = flightHeld || !!replay;
    const dt = held ? 0 : wallDt * ctx.timeScale;
    let subsystemDt = dt;
    this.run('input', s.input, dt);
    this.updateDgOffset();
    // Overpowering the autopilot disconnects it (the autoflight would otherwise overwrite the yoke every step).
    // Not during run= fast-forwarding, and not while paused (look-around keys are not flight controls).
    if (physics.autoflight.engaged && !ctx.paused && this.fastForwardLeft <= 0 && s.input.pilotFlying()) {
      physics.setAutoflight(false);
      s.ui.showToast('Autopilot disconnected');
    }
    const helicopterHolding = !!physics.autoflight.helicopter && physics.autoflight.engaged;
    if (this.fastForwardLeft > 0 && !ctx.paused && !this.careerHold) {
      // run=: as many fixed steps as fit in the budget, rendering in between so terrain keeps streaming.
      const t0 = performance.now();
      let simulated = 0;
      while (this.fastForwardLeft > 0 && performance.now() - t0 < FAST_FORWARD_BUDGET_MS) {
        const chunk = Math.min(this.fastForwardLeft, 0.25);
        physics.step(chunk);
        this.finishDemo();
        this.fastForwardLeft = Math.max(0, this.fastForwardLeft - chunk);
        simulated += physics.lastAdvance;
      }
      subsystemDt = Math.min(simulated, 0.1);
      this.frameSimDt = simulated;
      this.advanceClock(simulated);
      if (this.fastForwardLeft <= 0) this.fastForwardDone();
    } else {
      physics.advance(dt, ctx.timeScale, PHYSICS_BUDGET_MS);
      // What actually elapsed (less than dt when the budget cut time acceleration short).
      subsystemDt = physics.lastAdvance;
      this.frameSimDt = subsystemDt;
      this.advanceClock(subsystemDt);
      this.trackTimeScale(held ? 0 : wallDt, subsystemDt, physics.budgetLimited);
    }
    if (helicopterHolding && !physics.autoflight.engaged)
      s.ui.showToast(physics.autoflight.helicopter!.reason || 'Helicopter hold disconnected');
    this.finishDemo();
    ctx.simTime = physics.time;
    if (physics.lastAdvance > 0) this.flown = true;
    // The recorder keeps what was drawn while the flight ran; a replay writes a recorded state over it instead.
    if (replay) this.stepReplay(replay, wallDt);
    else if (physics.lastAdvance > 0 && physics.time <= this.recordUntil) this.recorder.record(physics.renderState, physics.time);
    // What the aircraft's and the cameras' animation advance by: the replay's own time while one runs.
    const visualDt = replay ? (replay.playing ? wallDt * replay.speed : 0) : subsystemDt;
    this.saveClock += wallDt;
    if (!replay && this.saveClock >= SAVE_INTERVAL_S) {
      this.saveClock = 0;
      this.persist();
    }

    applyPose(ctx.aircraftRoot, ctx.state.position, ctx.state.orientation);
    ctx.aircraftRoot.updateMatrixWorld(true);
    this.run('aircraft', s.aircraft, visualDt);
    this.airframeVisibility.setHidden(ctx.aircraftRoot, isFixedPanel(ctx));
    s.ui.refreshPanel();
    this.updateCamera(visualDt);
    this.run('sky', s.sky, subsystemDt);
    this.run('terrain', s.terrain, subsystemDt);
    this.run('airport', s.airport, subsystemDt);
    if (s.fauna) this.run('fauna', s.fauna, subsystemDt);
    try {
      s.panel.update(subsystemDt, ctx);
    } catch (e) {
      this.fail('panel', e);
    }
    // The Flight School: telemetry, runner, coach, safety, speech, UI models (needs the fresh panel readings).
    // (Not during a replay: they would read a recorded state as the flight's.)
    if (this.training && !replay) this.run('training', this.training, subsystemDt);
    if (this.traffic && !replay) this.run('traffic', this.traffic, subsystemDt);
    if (this.radio && !replay) this.run('radio', this.radio, subsystemDt);
    // The Career's job monitor (it reads frameSimDt: run= hands it the whole fast-forwarded time) and its strip.
    if (this.career && !replay) this.run('career', this.career, subsystemDt);
    s.ui.demoFlying = !!this.demo && this.demo.outcome !== 'taken-over';
    this.run('aircraftWeather', this.aircraftWeather, subsystemDt);
    this.prefetchOrography();
    this.run('ui', s.ui, subsystemDt);
    this.demoUi?.update(physics.state, ctx.controls, s.ui.menuOpen || !!this.schoolHold || this.careerHold);
    this.run('audio', s.audio, subsystemDt);
    try {
      this.cloudShadows.update(ctx.scene, ctx.weather);
      // A floodlit apron: the eye adapts to the lamps, not to the moonlit landscape (0 by day / aloft).
      this.post.artificialIlluminance = s.airport.artificialIlluminance(ctx.camera.position) * SCENE_UNITS_PER_LUX;
      this.post.render(ctx, subsystemDt);
    } catch (e) {
      this.fail('post', e);
    }
    this.frames++;
    this.updateReadiness(now);
  };

  /** Local time of day runs with the simulation (and its time scale); past midnight the date advances. */
  private advanceClock(simSeconds: number): void {
    if (this.params.clock) advanceTimeOfDay(this.weather, simSeconds);
  }

  /** Achieved time scale over ~1 s windows; tells the pilot once when the CPU limits time acceleration. */
  private trackTimeScale(wallDt: number, simDt: number, limited: boolean): void {
    const ctx = this.ctx;
    if (!(wallDt > 0)) return;
    this.scaleWall += wallDt;
    this.scaleSim += simDt;
    if (this.scaleWall >= 1) {
      ctx.achievedTimeScale = +(this.scaleSim / this.scaleWall).toFixed(2);
      this.scaleWall = this.scaleSim = 0;
      this.scaleWindows++;
    }
    // Only a real shortfall of a requested acceleration counts: not at 1x or slower (the budget can cut a
    // slow frame's catch-up during loading), not before the first measured window, not while loading.
    const measured = this.scaleWindows > 0;
    const accelerating = ctx.timeScale > 1 && this.ready && this.frames > TIME_SCALE_WARMUP_FRAMES;
    const achieved = ctx.achievedTimeScale ?? ctx.timeScale;
    const short = measured && achieved < 0.8 * ctx.timeScale;
    this.limitedFor = limited && accelerating ? this.limitedFor + wallDt : 0;
    if (this.limitedFor > 2 && short && !this.limitToastShown) {
      this.limitToastShown = true;
      this.systems.ui.showToast(`Time acceleration limited to about ${Math.max(1, Math.round(achieved))}x by the CPU`);
    }
    if (ctx.timeScale <= 1) this.limitToastShown = false;
  }

  private updateCamera(dt: number, cameras: CameraSystem = this.systems.cameras): void {
    const { ctx } = this;
    const fixed = this.fixedCamera;
    if (fixed) {
      ctx.camera.position.copy(fixed.pos);
      if (fixed.look) ctx.camera.lookAt(fixed.look);
      if (this.params.fov && ctx.camera.fov !== this.params.fov) {
        ctx.camera.fov = this.params.fov;
        ctx.camera.updateProjectionMatrix();
      }
      ctx.camera.updateMatrixWorld();
      return;
    }
    this.run('cameras', cameras, dt);
  }

  private run(name: string, sys: Subsystem, dt: number): void {
    try {
      sys.update(dt, this.ctx);
    } catch (e) {
      this.fail(name, e);
    }
  }

  private fail(name: string, e: unknown): void {
    if (this.failed.has(name)) return;
    this.failed.add(name);
    const msg = `${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`;
    this.errors.push(msg);
    console.error(`[sim] ${name} update failed (further errors from it are suppressed)`, e);
  }

  private fastForwardDone(): void {
    this.fastForwardLeft = 0;
    if (this.params.freeze) this.setPaused(true);
    this.post.snapExposure();
    if (this.readyPhase === 'fastForward') {
      this.readyPhase = 'streaming';
      this.readyStart = performance.now();
    }
  }

  /**
   * Terrain near the camera is in: nothing is being built, or (while the aircraft moves and new tiles are
   * requested all the time) nothing the view needs within NEAR_TERRAIN m is missing.
   */
  private terrainStreamed(): boolean {
    const st = this.systems.terrain.stats;
    return st.inflight === 0 || st.nearestMissing > NEAR_TERRAIN;
  }

  /** Queue the mountain-wave tiles the aircraft needs now and soon (orographyPrefetch.ts). */
  private prefetchOrography(): void {
    if (mountainWavesOf(this.weather) === 0) return;
    const st = this.physics.state;
    this.orography.update(this.physics.env.windField.orography, st.position.x, st.position.y, st.velocity.x, st.velocity.y);
  }

  /** The mountain-wave tiles at the aircraft are in (or the gain is 0): part of __ready. */
  private orographyReady(): boolean {
    if (mountainWavesOf(this.weather) === 0) return true;
    const field = this.physics.env.windField.orography;
    field.update(this.weather, this.physics.time);
    const p = this.physics.state.position;
    return field.ready(p.x, p.y);
  }

  /** __ready: loaded, run= done, terrain near the camera streamed in, exposure settled, a few frames drawn. */
  private updateReadiness(now: number): void {
    switch (this.readyPhase) {
      case 'streaming': {
        if ((this.terrainStreamed() && this.orographyReady()) || now - this.readyStart > READY_TIMEOUT_MS) {
          if (!this.orographyReady()) console.warn(`[sim] __ready after ${READY_TIMEOUT_MS} ms without the mountain-wave tiles at the aircraft`);
          const st = this.systems.terrain.stats;
          if (!this.terrainStreamed()) console.warn(`[sim] __ready after ${READY_TIMEOUT_MS} ms with ${st.inflight} terrain tiles still building`);
          this.post.snapExposure();
          this.readyPhase = 'settling';
          this.settleFrames = 0;
        }
        break;
      }
      case 'settling':
        // A second snap once the sky's asynchronous read-backs and the new tiles are in the picture.
        if (++this.settleFrames === 6) this.post.snapExposure();
        if (this.settleFrames >= 12 && this.terrainStreamed() && this.liveryBaked()) {
          this.readyPhase = 'ready';
          this.ready = true;
          (window as unknown as { __ready: boolean }).__ready = true;
        } else if (this.settleFrames >= 12 && now - this.readyStart > READY_TIMEOUT_MS) {
          this.readyPhase = 'ready';
          this.ready = true;
          (window as unknown as { __ready: boolean }).__ready = true;
        }
        break;
    }
  }

  // ------------------------------------------------------------------------------------ automation

  private installAutomation(): void {
    const sim = this;
    const api = {
      sim,
      get ctx() {
        return sim.ctx;
      },
      get physics() {
        return sim.physics;
      },
      get flightModel() {
        return sim.physics.fm;
      },
      /** Solve times of the mountain-wave tiles received from the orography worker. */
      get orography() {
        return sim.orography.timings;
      },
      get autoflight() {
        return sim.physics.autoflight;
      },
      get autopilot() {
        return sim.physics.autoflight.autopilot;
      },
      get post() {
        return sim.post;
      },
      get cloudShadows() {
        return sim.cloudShadows;
      },
      get systems() {
        return sim.systems;
      },
      /** The era this session is set in (src/world/era). */
      get era() {
        return era().id;
      },
      /** The circuit traffic (src/atc/TrafficSystem.ts), or null outside the present day. */
      get traffic() {
        return sim.traffic;
      },
      /** The era's FaunaSystem (stats: visible, terrainCalls, reallocs, cpuMs), or null (the present day). */
      get fauna() {
        return sim.systems?.fauna ?? null;
      },
      get errors() {
        return sim.errors;
      },
      /** 'reversed' (reversed-Z float depth) or 'log' (logarithmic depth, gl_FragDepth). */
      get depthMode() {
        return depthModeOf(sim.ctx.renderer);
      },
      /** Duration of the last shader warm-up (boot or quality change), ms. */
      get bootPhases() {
        return sim.bootPhases;
      },
      get warmUpMs() {
        return sim.warmUpMs;
      },
      /** Advance the simulation `seconds` right now (exact fixed steps, the clock too); returns summary(). */
      step(seconds: number) {
        sim.physics.step(seconds);
        sim.finishDemo();
        sim.advanceClock(sim.physics.lastAdvance);
        sim.ctx.simTime = sim.physics.time;
        catchmentFlow.update(sim.physics.lastAdvance, sim.weather, sim.ctx.simTime);
        return api.summary();
      },
      /** Live catchment rainfall-runoff & hydro dam storage / spillway regulation hooks. */
      hydrology: {
        get summary() {
          return catchmentFlow.summary;
        },
        /** The hydro dams sited in this world (position, heading, levels; without the reservoir grids). */
        get dams() {
          return catchmentFlow.sites.map(({ reservoir: _r, ...d }) => d);
        },
        setRunoff(mult: number | null) {
          catchmentFlow.setRunoffOverride(mult);
          return catchmentFlow.summary;
        },
      },
      /** Repair the aircraft in place (damage cleared, no restart); false with nothing to repair. */
      repair: () => sim.repairAircraft(),
      /** Instant replay: start / stop, and its state (null: none running). */
      replay: {
        start: () => sim.startReplay(),
        stop: () => sim.stopReplay(),
        get state() {
          return sim.replay ? { ...sim.replay, start: sim.recorder.start, end: sim.recorder.end } : null;
        },
        get recorded() {
          return sim.recorder.duration;
        },
      },
      reset(id: ScenarioId) {
        // A scenario reset ends a lesson in progress ('abandoned', logged), as the menu's buttons do.
        sim.training?.end();
        sim.resetScenario(id);
        return api.summary();
      },
      /** Shared live R22 script, phase history and 4 Hz trace. No state/force writes. */
      demo: {
        start: (id: R22DemoId) => sim.startDemo(id),
        stop: () => sim.systems.input.takeControl(),
        state: () => sim.demo ? { id: sim.demo.id, time: sim.demo.time, phase: sim.demo.phase,
          action: sim.demo.action, outcome: sim.demo.outcome, phases: [...sim.demo.phases] } : null,
        trace: () => sim.demo?.samples ?? [],
      },
      /** The Flight School (section 5.10). */
      training: {
        start: (id: string, opts: { phase?: string; brief?: boolean; standard?: 'easa' | 'faa' } = {}) => sim.training?.start(id, opts),
        state: () => sim.training?.state() ?? null,
        input: (kind: Parameters<TrainingSystem['input']>[0]) => sim.training?.input(kind),
        skipStep: () => sim.training?.input('skipStep'),
        end: () => sim.training?.end(),
        result: () => sim.training?.runner?.result() ?? null,
        transcript: () => [...(sim.training?.speech.transcript ?? [])],
        profile: () => sim.training?.profile() ?? null,
        export: (includeTraces = true) => sim.training?.exportFile(includeTraces, false) ?? null,
        import: (json: string, mode: 'replace' | 'merge' = 'replace') => sim.training?.importJson(json, mode) ?? 'no Flight School',
        command: (cmd: Parameters<TrainingSystem['command']>[0]) => sim.training?.command(cmd),
        get runner() {
          return sim.training?.runner ?? null;
        },
        get store() {
          return sim.training?.store ?? null;
        },
        get system() {
          return sim.training;
        },
      },
      setAutoflight(on: boolean, useScenarioPlan = true) {
        sim.physics.setAutoflight(on, useScenarioPlan);
        return sim.physics.autoflight.phase;
      },
      pause(paused = true) {
        sim.setPaused(paused);
      },
      setCamera(mode: CameraMode) {
        sim.setCameraMode(mode);
      },
      setFixedCamera(pos: [number, number, number], look: [number, number, number] | null = null) {
        sim.setFixedCamera(pos, look);
      },
      setWeather(w: Partial<WeatherSettings>) {
        // A base without a top keeps the layer depth, as the URL's base= and the era presets do.
        const values = { ...w };
        deriveCloudTop(values, sim.weather);
        Object.assign(sim.weather, values);
        sim.ctx.events.emit('weatherChanged', {});
      },
      /**
       * Switch the aircraft as the menu does (commands.setAircraft), resolving when the flight goes on: 'hot' in place,
       * or 'reload' (the page is going). See AircraftSwapResult.
       */
      swapAircraft: (id: AircraftId) => sim.swapAircraft(id),
      /** The last aircraft switch, or null. */
      get lastSwap() {
        return sim.lastSwap;
      },
      /** The Career (docs/career.md "Automation"), or null outside the present day. */
      career: sim.career ? careerAutomation(sim.career) : null,
      /** The panel GPS's direct-to target and the radios' tuning (for the Career's browser checks). */
      gps: () => gpsTarget(),
      radios: () => radioTuning(),
      /** Resume on reload: what boot did, and save / read / clear the stored snapshot. */
      resume: {
        get decision() {
          const d = sim.bootDecision;
          return d && (d.kind === 'resume' ? { kind: d.kind, ageMs: d.ageMs, scenario: d.snapshot.scenario } : d);
        },
        get savesWritten() {
          return sim.savesWritten;
        },
        save: () => sim.persist(),
        stored: () => loadSnapshot(sim.store, sim.aircraftId),
        clear: () => clearSnapshot(sim.store, sim.aircraftId),
      },
      /** JSON-friendly snapshot of the aircraft (SI units plus knots/feet for convenience). */
      summary() {
        const s = sim.physics.state;
        const g = s.gear;
        return {
          aircraft: sim.physics.definition.id,
          scenario: sim.physics.scenario.id,
          time: +s.time.toFixed(3),
          north: +s.position.x.toFixed(2),
          east: +s.position.y.toFixed(2),
          altitudeMSL: +s.altitudeMSL.toFixed(2),
          altitudeAGL: +s.altitudeAGL.toFixed(2),
          altitudeFt: Math.round(s.altitudeMSL / 0.3048),
          headingDeg: +((s.heading * 180) / Math.PI).toFixed(1),
          pitchDeg: +((s.pitch * 180) / Math.PI).toFixed(2),
          rollDeg: +((s.roll * 180) / Math.PI).toFixed(2),
          kias: +(s.ias / 0.514444).toFixed(1),
          groundSpeed: +s.groundSpeed.toFixed(2),
          verticalSpeedFpm: Math.round(s.verticalSpeed / 0.00508),
          rpm: Math.round(s.engine.rpm),
          rotorRpm: s.rotorcraft?.rotorRpm,
          demo: api.demo.state(),
          engines: s.engines.map((e) => ({ rpm: Math.round(e.rpm), propRpm: Math.round(e.propRpm), running: e.running })),
          gear: { lever: g.lever, extension: g.extension.map((x) => +x.toFixed(3)), locked: [...g.locked], inTransit: g.inTransit },
          engineSelection: sim.ctx.engineSelection ?? 'all',
          onGround: s.onGround,
          crashed: s.crashed,
          crashReason: s.crashReason,
          autoflight: sim.physics.autoflight.phase,
          paused: sim.ctx.paused,
          timeOfDay: +sim.weather.timeOfDay.toFixed(4),
          timeScale: sim.ctx.timeScale,
          achievedTimeScale: sim.ctx.achievedTimeScale,
          frames: sim.frames,
        };
      },
    };
    (window as unknown as { __sim: typeof api }).__sim = api;
  }
}

/** Offer a text file to save (the Career's export): a Blob behind a temporary link. */
function downloadText(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Put `href` in the address bar without a reload (history.replaceState); never throws. */
function replaceUrl(href: string): void {
  try {
    if (href !== window.location.href) window.history.replaceState(window.history.state, '', href);
  } catch {
    /* a sandboxed page without history: the address stays */
  }
}

/** Take one parameter out of the page's address without a reload (history.replaceState); never throws. */
function dropUrlParam(name: string): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(name)) return;
    url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    /* a sandboxed page without history: the parameter stays */
  }
}
