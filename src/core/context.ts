// Render-side contract: the context object handed to every visual/audio/UI subsystem each frame,
// and the conventions all three.js code in this project follows.
//
// RENDERING CONVENTIONS
//   - Scene units are metres. World coordinates are the NED->three mapping in frames.ts (y = altitude MSL).
//   - Depth (near 0.1 m, far 400 km): the simulator uses a reversed-Z float depth buffer where the browser has
//     EXT_clip_control, else three's logarithmic depth buffer (renderSetup.ts). Prefer built-in materials
//     (optionally patched with onBeforeCompile); a raw ShaderMaterial that writes depth must include three's
//     logdepthbuf_* shader chunks (no-ops under reversed-Z) so it agrees with everything else in both modes.
//     Never write gl_FragDepth unconditionally: it disables early-Z. Read scene depth only through DEPTH_GLSL.
//   - Lighting is HDR, linear, scene-referred. The scene renders to a float target with NoToneMapping; the
//     post-processing chain does aerial perspective, clouds, bloom, exposure and tone mapping. Materials must
//     not tone map or gamma encode themselves.
//   - The sky module owns the sun/moon directional light, ambient light, shadows and scene.environment.
//     Other modules only add local emissive/point lights (aircraft lights, runway lights) and set
//     castShadow / receiveShadow on their meshes. They read ctx.sky for anything sun-dependent.
//   - Distance haze is applied in post from the depth buffer, so materials must not use scene.fog.
//   - PHOTOMETRIC SCALE: light is in physical units scaled by SCENE_UNITS_PER_LUX. A surface luminance of L cd/m^2
//     is L * SCENE_UNITS_PER_LUX in the HDR buffer; an illuminance of E lux is a light colour*intensity of
//     E * SCENE_UNITS_PER_LUX. Noon sunlight is therefore ctx.sky.sunColor ~ 1e4, sky ambient ~ 500, a moonlit
//     scene ~ 0.02. Auto exposure in the post chain brings this to display range. Emissive sources (lamps,
//     displays, lit windows) must be specified in cd/m^2 (or candela for point sources) times this constant:
//     e.g. an LCD ~ 200-500 cd/m^2, an instrument backlight ~ 5-20 cd/m^2, a runway edge light ~ 1e4-1e5 cd/m^2
//     over its lens, a landing light ~ 1e5 candela.

import type { PanelView } from '../instruments/fixedPanel';
import type * as THREE from 'three';
import type { AircraftDefinition, AircraftPresentation } from '../aircraft/types';
import type { AircraftId, AircraftState, ControlInputs, Environment, WeatherSettings } from './types';
import type { EraId } from '../world/era/types';
import type { FaunaSpeciesId } from '../world/fauna/types';
import type { LocalPrecip } from '../physics/weather/stormPrecip';
import type { HailState } from '../sim/weather/hailExposure';
import type { HailDamageState } from '../sim/weather/hailDamage';

export const CAMERA_NEAR = 0.1;
export const CAMERA_FAR = 400_000;
/** Scene radiance units per cd/m^2 (and light intensity units per lux). See PHOTOMETRIC SCALE above. */
export const SCENE_UNITS_PER_LUX = 0.1;

export type QualityLevel = 'low' | 'medium' | 'high' | 'ultra';
export type CameraMode = 'cockpit' | 'chase' | 'orbit' | 'flyby' | 'tower';
/**
 * Start scenarios. 'safari' is the Cretaceous era's airborne start (src/sim/scenarios.ts; not in SCENARIO_IDS,
 * which the present-day suites iterate; src/sim/params.ts URL_SCENARIO_IDS lists every id a URL may name).
 */
export type ScenarioId = 'runway' | 'apron' | 'final' | 'cruise' | 'downwind' | 'safari';

/** Lighting state published by the sky module every frame. Vectors are in three.js world space. */
export interface SkyState {
  /** Unit vector toward the sun. */
  sunDir: THREE.Vector3;
  /** Unit vector toward the moon. */
  moonDir: THREE.Vector3;
  /** Linear RGB colour of direct sunlight reaching the ground (already attenuated by the atmosphere), times its intensity. */
  sunColor: THREE.Color;
  /** Linear RGB colour of direct moonlight reaching the ground, times its intensity (black when the moon is down). */
  moonColor: THREE.Color;
  /** Linear RGB sky-dome ambient (upper hemisphere average). */
  skyColor: THREE.Color;
  /** Linear RGB colour of the horizon haze the scene fades into with distance. */
  hazeColor: THREE.Color;
  /**
   * Haze the aerial-perspective pass applies, so other effects (clouds, lights) can fade identically:
   * extinction coefficient at sea level (1/m) falling off as exp(-altitudeMSL / hazeScaleHeight).
   */
  hazeExtinction: number;
  hazeScaleHeight: number;
  /** 1 in full daylight, 0 at night; smooth through twilight. */
  dayFactor: number;
}

/**
 * Actions any module (UI, input) may request; implemented by the main loop (src/sim/Simulator.ts).
 * Key ownership: the shell toggles pause on P (input keeps Pause/Break and gamepad Start), toggles the
 * autopilot on A and restarts the scenario on Shift+R; the UI owns Escape, F8 and F9.
 */
export interface SimCommands {
  reset(scenario: ScenarioId): void;
  /** Repair the aircraft where it is (damage cleared, no restart); false when there was nothing to repair. */
  repair?(): boolean;
  /** Start the instant replay of the last 90 s (sim/replay.ts); false when nothing is recorded yet. */
  replay?(): boolean;
  setPaused(paused: boolean): void;
  setCameraMode(mode: CameraMode): void;
  setPanelView?(view: PanelView): void;
  /** Hide or show the yokes / sticks in the 3D cockpit (a view preference: the controls still work). */
  setYokeHidden?(hidden: boolean): void;
  setTimeScale(scale: number): void;
  setQuality(q: QualityLevel): void;
  /**
   * 3D render scale, 0.5..1 (times the device-pixel-ratio cap; the DOM UI keeps the native ratio).
   * Optional for older mocks; the simulator implements it.
   */
  setRenderScale?(scale: number): void;
  /**
   * Flight School: put the aircraft at a lesson start (curtain + physics.resetTo) and resolve when it is
   * flying again. `sc` is a src/sim/scenarios.ts `Scenario` built by src/sim/starts.ts buildStart(); typed
   * `unknown` here so the render-side contract does not depend on the sim layer. Optional: free flight and
   * older mocks do not implement it.
   */
  startFrom?(sc: unknown, opts: { lessonId: string; label: string }): Promise<void>;
  /**
   * Choose another aircraft. In free flight (aircraftHotSwap() true and no `opts.open`) the type is switched in place:
   * the world stays loaded and the flight carries on in the new type from the same position, velocity and attitude
   * (src/sim/Simulator.ts swapAircraft). Otherwise, and whenever the new type cannot be loaded, it stores the
   * preference ('fs.aircraft') and RELOADS the page without the URL parameters that would undo the choice (aircraft,
   * scenario, lesson, phase, brief, resume, career), plus `school=1` when `opts.open` is 'school', or `career=1` (and
   * no `school`) when it is 'career' (the Career's type switch). Optional: older mocks do not implement it.
   */
  setAircraft?(id: AircraftId, opts?: { open?: 'school' | 'career' }): void;
  /**
   * setAircraft would switch the type in place now (keeping the flight) rather than reload: no lesson, Career job,
   * R22 demonstration or curtain in the way. The menu then asks no "Leave this flight?". Optional (absent: false).
   */
  aircraftHotSwap?(): boolean;
  /** Carburettor-icing realism toggle: stores 'fs.carbIcing' ('0' = off; absent = on) and sets ctx.carbIcing. */
  setCarbIcing?(on: boolean): void;
  /**
   * Choose another era (Deep Time): saves the flight, stores the preference ('fs.era') and RELOADS the page without
   * the URL parameters that would undo the choice (src/sim/eraChoice.ts eraSwitchUrl). The era is selected at boot
   * only. Optional: older mocks do not implement it.
   */
  setEra?(id: EraId): void;
  /**
   * Choose another world seed: saves the flight, stores the preference ('fs.seed') and RELOADS the page without the
   * URL parameters that would undo the choice (src/sim/seedChoice.ts seedSwitchUrl). Optional: older mocks do not
   * implement it.
   */
  setSeed?(seed: number): void;
  /**
   * Moon size setting (night sky; 1 = real size .. 5, src/sim/skyPrefs.ts): stores 'fs.moonScale' and sets
   * ctx.moonScale; applies live. Optional: older mocks do not implement it.
   */
  setMoonScale?(scale: number): void;
  /**
   * 3D cockpit render resolution on a HiDPI screen (src/sim/displayPrefs.ts): 'auto', 1, 1.25 or 1.5 x CSS pixels;
   * stores 'fs.cockpitSharpness', sets ctx.cockpitSharpness and applies live. Optional: older mocks do not implement it.
   */
  setCockpitSharpness?(v: 'auto' | 1 | 1.25 | 1.5): void;
}

export interface SimEvents {
  touchdown: { wheel: 'nose' | 'left' | 'right'; sinkRate: number };
  crash: { reason: string };
  /**
   * Landing damage (physics/damage.ts): one per new item the flight model recorded in a step (a hard landing, a
   * bent or collapsed leg, a propeller strike, an airframe scrape). Never for the items a restore brought back.
   * Emitted by SimPhysics; damage is not a crash (no dialog); 'disabling' damage disengages the autoflight.
   */
  damage: { item: import('../physics/damage').DamageItem; severity: import('../physics/damage').DamageSeverity; text: string };
  /**
   * A new start. `scenario` is the base scenario id (a lesson start maps onto one, see
   * src/sim/starts.ts baseScenario); `lessonId` is set when the start belongs to a Flight School lesson.
   */
  reset: { scenario: ScenarioId; lessonId?: string };
  /**
   * Flight School lifecycle for audio ducking and UI: lesson start/end, control authority changes
   * (`detail` 'student' | 'instructor') and phase entries (`detail` = phase id).
   */
  lesson: { kind: 'start' | 'end' | 'authority' | 'phase'; lessonId: string; detail?: string };
  paused: { paused: boolean };
  cameraMode: { mode: CameraMode };
  weatherChanged: Record<string, never>;
  qualityChanged: { quality: QualityLevel };
  /** Gear events for sound and UI: a leg unlocked, reached down-and-locked, or reached up. Emitted by SimPhysics. */
  gear: { kind: 'unlock' | 'downLocked' | 'up'; leg: 0 | 1 | 2 };
  /**
   * A caution and warning panel legend has just lit (PC-12 CAWS): emitted on the EDGE of a new red ('warning') or
   * amber ('caution') legend, never for legends already lit at a spawn or reset. The audio chimes on it.
   */
  caws: { level: 'warning' | 'caution' };
  /**
   * A species seen close (within 500 m, below 300 m AGL): on its first approach in a session, then again on each
   * approach at least 25 m closer than the last emit (the Field Guide's closest distance). Emitted by the FaunaSystem.
   */
  faunaSighted: { species: FaunaSpeciesId; distanceM: number };
  /** A lightning strike began (LightningOverlay). Position NED m, altitude m MSL, energy 0..1, kind cloud-to-ground or intracloud. */
  lightning: { id: number; kind: 'cg' | 'ic'; north: number; east: number; altM: number; energy: number; strokes: number };
  /**
   * Career job lifecycle (src/career, docs/career.md): a job's flight placed at its origin ('start') or settled,
   * abandoned or lost ('end'). `jobId` is the offer id. Emitted by the CareerSystem only; absent outside the Career.
   */
  career: { kind: 'start' | 'end'; jobId: string };
}

export interface EventBus {
  on<K extends keyof SimEvents>(type: K, handler: (e: SimEvents[K]) => void): () => void;
  emit<K extends keyof SimEvents>(type: K, e: SimEvents[K]): void;
}

export interface SimContext {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Root object posed at the aircraft CG with the aircraft attitude each frame, before subsystems update. */
  aircraftRoot: THREE.Object3D;
  /**
   * Latest flight model output, as rendered: a copy of the physics state whose position/attitude are
   * interpolated between the last two fixed physics steps (src/sim/SimPhysics.ts). Same object every frame.
   */
  state: AircraftState;
  /** Mutable pilot inputs; the input module writes, everything else reads. */
  controls: ControlInputs;
  /** Mutable weather/time settings; UI writes (then emits weatherChanged), physics and sky read. */
  weather: WeatherSettings;
  env: Environment;
  sky: SkyState;
  /** Wall-clock-independent simulation time, s (the flight model's clock; restarts at 0 on a scenario reset). */
  simTime: number;
  paused: boolean;
  /** Requested time acceleration (1 = real time). */
  timeScale: number;
  /**
   * Time acceleration actually achieved over the last second (simulated / wall time; lower than timeScale
   * when the physics hits its per-frame CPU budget). Optional for older mocks; the simulator always sets it.
   */
  achievedTimeScale?: number;
  /** Current 3D render scale (0.5..1, times the capped pixel ratio), read-only; kept by the simulator. */
  renderScale?: number;
  cameraMode: CameraMode;
  /** Cockpit presentation; absent on older test contexts means 3D. */
  panelView?: PanelView;
  /** The 3D cockpit's control columns are hidden (Shift+H); absent means shown. */
  yokeHidden?: boolean;
  /** CSS pixels reserved by the fixed canvas and its section bar. */
  fixedPanelHeight?: number;
  quality: QualityLevel;
  commands: SimCommands;
  events: EventBus;
  /**
   * The type being flown. Same object for the whole session. For the shell and the UI: a subsystem receives its
   * per-type data by constructor option and does not read this in update() (test fakes omit it).
   */
  aircraft: AircraftDefinition;
  presentation: AircraftPresentation;
  /** Which engine(s) the engine keys act on; written by the input system every frame. Absent = 'all'. */
  engineSelection?: 'all' | 0 | 1;
  /** Carburettor icing enabled (default true). SimPhysics passes PropulsionInput.moisture only while it is not false. */
  carbIcing?: boolean;
  /**
   * The era the world is set in (src/world/era; the same for the whole session). Absent on test fakes and older
   * mocks means 'present'. Subsystems read src/world/era/eraState.ts era() for its data.
   */
  era?: EraId;
  /**
   * Presentation size of the Moon, a multiple of its real size above 35 deg altitude (1..5; it grows further
   * toward the horizon, src/render/sky/moon.ts). Absent on test fakes and dev pages: DEFAULT_MOON_SCALE (4).
   */
  moonScale?: number;
  /** The 3D cockpit's resolution setting (SimCommands.setCockpitSharpness). Absent on test fakes: 'auto'. */
  cockpitSharpness?: 'auto' | 1 | 1.25 | 1.5;
  /** Live weather effects state the overlays publish for other modules (audio, UI). Absent on test fakes and older stubs. */
  weatherFx?: WeatherFx;
}

/** See SimContext.weatherFx. The simulator and the dev harness create it with every value 0. */
export interface WeatherFx {
  /** Current flash: three.js world position and luminous energy (scene units); energy 0 when none. */
  flash: { x: number; y: number; z: number; energy: number };
  /**
   * The precipitation at the aircraft this frame (physics/weather/stormPrecip.ts localPrecipAt: the stratiform fields
   * and the storm cells), written by sim/weather/aircraftWeather.ts; absent on dev pages and test fakes.
   */
  precip?: LocalPrecip;
  /** The hail on the airframe (sim/weather/hailExposure.ts), written with `precip`. */
  hail?: HailState;
  /**
   * The hail damage of the flight (sim/weather/hailDamage.ts, SimPhysics.hailDamage.state; the same object for the
   * whole session). Absent on dev pages and test fakes: no damage.
   */
  damage?: HailDamageState;
}

/** A per-frame subsystem. update() runs once per rendered frame with the real frame dt (0 when paused). */
export interface Subsystem {
  init(ctx: SimContext): void | Promise<void>;
  update(dt: number, ctx: SimContext): void;
  dispose?(): void;
}

export function createEventBus(): EventBus {
  const handlers = new Map<string, Set<(e: never) => void>>();
  return {
    on(type, handler) {
      let set = handlers.get(type);
      if (!set) handlers.set(type, (set = new Set()));
      set.add(handler as (e: never) => void);
      return () => set.delete(handler as (e: never) => void);
    },
    emit(type, e) {
      handlers.get(type)?.forEach((h) => (h as (e: unknown) => void)(e));
    },
  };
}

/**
 * A full-screen HDR effect that the post-processing pipeline runs after the opaque scene render and
 * before bloom / exposure / tone mapping (e.g. aerial perspective, volumetric clouds). Effects run in
 * the order they were added; each reads the previous colour buffer and writes the next.
 */
export interface SceneEffect {
  readonly name: string;
  setSize(width: number, height: number): void;
  /**
   * @param input  HDR linear scene colour so far.
   * @param depth  Scene depth texture (reversed-Z or logarithmic; decode with DEPTH_GLSL from shaderLib.ts).
   * @param output Target to write the composited result to.
   */
  render(
    renderer: THREE.WebGLRenderer,
    input: THREE.Texture,
    depth: THREE.DepthTexture,
    output: THREE.WebGLRenderTarget,
    ctx: SimContext,
    dt: number,
  ): void;
  /**
   * Whether this frame needs render(): false when the effect would only copy its input, and PostPipeline then
   * skips it without a draw (the next effect reads the same input). Called once per frame, before the effect's
   * render slot, with the same context; it may update the state a skipped render would have left (fog uniform,
   * strike schedule). Absent: always rendered. The shader warm-up renders every effect whatever this returns.
   */
  active?(ctx: SimContext): boolean;
  /**
   * A translucent layer this effect drew over the scene in its last render (clouds), or null. The temporal
   * stabilisation reprojects its pixels at the layer's distance instead of the depth buffer's.
   */
  reprojectionLayer?(): ReprojectionLayer | null;
  dispose?(): void;
}

/** See SceneEffect.reprojectionLayer. Both textures cover the screen (any resolution). */
export interface ReprojectionLayer {
  /** r: log2(1 + distance along the view ray to the layer's front, m). */
  readonly distance: THREE.Texture;
  /** a: transmittance of the layer (1 = nothing drawn). */
  readonly transmittance: THREE.Texture;
  /** How far the layer moved since the previous frame (wind), m (three.js world). */
  readonly drift?: THREE.Vector3;
}
