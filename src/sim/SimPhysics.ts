// The simulation core of the application: flight model, world environment, pilot controls, autoflight,
// scenario resets and fixed-step time keeping. No DOM or WebGL, so node tests run exactly what the
// browser runs.
//
// TIME KEEPING
//   The flight model is advanced in fixed steps of 1/physicsRate s (240 Hz), each preceded by one
//   autoflight update. Rendering calls advance(frameDt): frame time (times the time scale) accumulates and
//   whole steps are run; catch-up is clamped (at most MAX_FRAME_SIM s of simulation per frame, the excess is
//   dropped) so a slow frame can never cause a spiral of death. The remainder gives an interpolation factor:
//   `renderState` is a copy of the flight model's state with position/attitude interpolated between the
//   last two steps, so motion is smooth at any refresh rate (at the cost of <= one step of latency).
//   step(seconds) runs an exact number of steps as fast as possible (scripts, tests, run=).
//
// TIME ACCELERATION
//   The physics costs ~0.12-0.15 ms per 240 Hz step, so 16x would need ~0.5 s of CPU per wall second on top
//   of rendering. Two measures keep the display smooth (as X-Plane / MSFS do):
//   - above COARSE_TIME_SCALE, while airborne and clear of the ground, the flight model runs at
//     COARSE_RATE (120 Hz) instead of 240 Hz, and above 8x at 60 Hz (X-Plane runs its whole flight model
//     at the frame rate): cruise and pattern states agree within 0.2 kt / 0.1 m / 0.1 deg over 5 minutes
//     with turbulence (tests/sim/timeAcceleration.test.ts); gear contact always gets the full rate;
//   - advance() takes a CPU budget: when the steps due would exceed it, the remaining backlog is dropped
//     (the achieved time scale drops) instead of the frame rate collapsing. `lastAdvance` is the simulated
//     time that actually elapsed in the rendered state, which is what the subsystems should receive.
//
// THE AIRCRAFT
//   The type given at construction (SimPhysicsOptions.aircraft, default the Cessna 172S): its flight model, its
//   scenarios and its scripted pilot. Everything goes through the AircraftFlightModel interface. setAircraft swaps
//   the type in place (sim/aircraftSwap.ts): a new flight model, autoflight and STAB ASSIST under the same instance,
//   controls, render state, environment and clock, trimmed through resetTo and then given the old rigid-body state.

import { setStartField } from './startField';
import { resetRadios, selectCdi, selectMic, setCom, setNav } from '../instruments/dynamics/radios';
import type { AircraftDefinition } from '../aircraft/types';
import { quat, v3, type Quat, type Vec3 } from '../core/math';
import type { CameraMode, EventBus, QualityLevel, ScenarioId } from '../core/context';
import {
  applyControls,
  cloneControls,
  copyControls,
  defaultControls,
  DEFAULT_AIRCRAFT_ID,
  type AircraftState,
  type ControlInputs,
  type Environment,
  type GearState,
  type InitialConditions,
  type WeatherSettings,
} from '../core/types';
import { createFlightModel, createFlightModelFor, type SimEnvironment } from '../physics';
import type { AircraftFlightModel, LoadingRequest } from '../physics/interfaces';
import type { StepController } from '../training/types';
import { Autoflight } from './autoflight';
import { StabilityAssist } from './rotorcraft/stabilityAssist';
import { SNAPSHOT_SCHEMA, snapshotSystems, type FlightSnapshot } from './resume';
import { buildScenario, type Scenario } from './scenarios';
import type { StartSpec } from './starts';
import { createWorldEnvironment } from './worldEnvironment';
import { captureSwapState, swapScenario, SWAP_STILL_SPEED, type SwapState } from './aircraftSwap';
import { sunDirectionNED } from '../core/world';
import { reanchorStorms } from './weatherPresets';
import { StormField } from '../physics/weather/stormField';
import { emptyLocalPrecip, localPrecipAt } from '../physics/weather/stormPrecip';
import { HAIL_DAMAGE_DT_S, HailDamage, ROTOR_STATION } from './weather/hailDamage';

/** Most simulated time one advance() call may run per unit of time scale, s. */
const MAX_FRAME_SIM = 0.1;
/** Time scales above this may run the flight model at COARSE_RATE while airborne. */
export const COARSE_TIME_SCALE = 4;
/** Physics rate for accelerated airborne flight, Hz (above 8x: half of it). */
export const COARSE_RATE = 120;
/** Height above ground (and no wheel contact) required for the coarse rate, m. */
const COARSE_MIN_AGL = 60;
/** An airborne start at or below this true airspeed counts as a hover start (SimProfile.hoverIntoWind), m/s. */
const HOVER_START_TAS = 0.5;

/**
 * Emits the 'gear' events of a retractable gear (sound and UI) by comparing state.gear after each step with the
 * step before: a leg leaving its down lock ('unlock'), reaching it ('downLocked'), reaching up ('up'). A fixed
 * gear never moves, so nothing is compared.
 */
export class GearEvents {
  private readonly locked = [true, true, true];
  private readonly up = [false, false, false];

  /** Take the present gear as the starting point (after a reset or a restore): no event for it. */
  sync(g: GearState): void {
    for (let i = 0; i < 3; i++) {
      this.locked[i] = g.locked[i];
      this.up[i] = g.extension[i] <= 0;
    }
  }

  update(g: GearState, emit: (kind: 'unlock' | 'downLocked' | 'up', leg: 0 | 1 | 2) => void): void {
    if (!g.retractable) return;
    for (let i = 0; i < 3; i++) {
      const leg = i as 0 | 1 | 2;
      const locked = g.locked[i];
      const up = g.extension[i] <= 0;
      if (this.locked[i] && !locked) emit('unlock', leg);
      else if (!this.locked[i] && locked) emit('downLocked', leg);
      if (up && !this.up[i]) emit('up', leg);
      this.locked[i] = locked;
      this.up[i] = up;
    }
  }
}

export interface SimPhysicsOptions {
  /** The live weather object (shared with the UI and the renderer). */
  weather: WeatherSettings;
  /** Where touchdown / crash events go. Optional (tests). */
  events?: EventBus;
  /** Live controls object to drive (ctx.controls). Default: a fresh one for the aircraft. */
  controls?: ControlInputs;
  /** The type flown. Default: the Cessna 172S. */
  aircraft?: AircraftDefinition;
  /** Control-gyro configuration (URL config=amcs|ics; AH-56A): added to every reset's initial conditions. A restored
   *  snapshot's own RotorcraftState.controlGyro.mode wins over it. */
  rotorcraftConfig?: 'amcs' | 'ics';
  /** URL halfp=1: arm the scripted half-P hop on every reset (AH-56A ICS demo/test hook). */
  forceHalfPHop?: boolean;
}

/** Deep-copy plain data (numbers, booleans, strings, nested objects and arrays) from src into dst. */
export function copyInto<T extends object>(dst: T, src: T): T {
  for (const key of Object.keys(src) as (keyof T)[]) {
    const v = src[key];
    if (v !== null && typeof v === 'object') {
      if (dst[key] === null || typeof dst[key] !== 'object') (dst as Record<keyof T, unknown>)[key] = Array.isArray(v) ? [] : {};
      copyInto(dst[key] as object, v as object);
    } else dst[key] = v;
  }
  return dst;
}

/**
 * Make dst's keys and array lengths those of src (recursively): what copyInto leaves behind when the shape of the
 * state changes (a type swap: `rotorcraft` on a helicopter's state, the second engine of a twin).
 */
export function pruneTo(dst: object, src: object): void {
  const d = dst as Record<string, unknown>;
  const s = src as Record<string, unknown>;
  if (Array.isArray(dst) && Array.isArray(src) && dst.length > src.length) dst.length = src.length;
  for (const key of Object.keys(d)) {
    if (!(key in s)) delete d[key];
    else if (d[key] !== null && typeof d[key] === 'object' && s[key] !== null && typeof s[key] === 'object') pruneTo(d[key] as object, s[key] as object);
  }
}

/** The scripted pilot of a type, as every SimPhysics builds it (the constructor and setAircraft). */
function buildAutoflight(def: AircraftDefinition): Autoflight {
  const autoflight = new Autoflight(def.sim.autoflight, def.reference, def.geometry.restHeight, { gains: def.autopilot, flaps: def.controls.flaps, rotorcraft: def.rotorcraft });
  // The helicopter hold slows to a hover when engaged at low speed on a type that asks for it (the Bo 105).
  if (autoflight.helicopter && def.sim.heliHoldSlowToHover) autoflight.helicopter.slowToHover = { ...def.sim.heliHoldSlowToHover };
  // ... and holds the speed over the ground it was engaged at on a type that asks for it (the Bo 105).
  if (autoflight.helicopter && def.sim.heliHoldGroundSpeed) autoflight.helicopter.groundSpeedTarget = true;
  // ... and flies the type's own laws where it has them (the AH-56A: SimProfile.heliHold).
  if (autoflight.helicopter && def.sim.heliHold) autoflight.helicopter.tuning = def.sim.heliHold;
  return autoflight;
}

/**
 * Panel-light dimmer a flight starts with at night (sun more than 6 degrees below the horizon), when the
 * scenario's own setting is brighter (agent choice: the day setting, 0.6, floods the panel at ~3 lx; at night a
 * pilot turns the flood and the backlighting down to just readable to keep the eye dark-adapted for the view out).
 */
export const NIGHT_PANEL_LIGHT = 0.2;
const NIGHT_SUN_SIN = Math.sin((-6 * Math.PI) / 180);

export class SimPhysics {
  /** The flight model of the type flown (replaced by setAircraft; read it afresh, do not keep it). */
  fm: AircraftFlightModel;
  /** The type flown (fm.definition; replaced by setAircraft). */
  definition: AircraftDefinition;
  readonly env: SimEnvironment;
  readonly controls: ControlInputs;
  /** The type's scripted pilot (replaced by setAircraft). */
  autoflight: Autoflight;
  /** State for rendering: fm.state with interpolated position and attitude. Same object for the whole run. */
  readonly renderState: AircraftState;
  /** Full-rate step of the type flown, s (replaced by setAircraft). */
  stepSize: number;
  scenario!: Scenario;
  /** Engage the autoflight on every reset (ap=1). */
  autoflightOnReset = false;
  /** Total simulated steps since the last reset. */
  steps = 0;
  /** Simulated time the rendered state advanced during the last advance() / step() call, s. */
  lastAdvance = 0;
  /** True when the last advance() stopped at its CPU budget and dropped simulated time. */
  budgetLimited = false;
  /**
   * The Flight School instructor-pilot, or null. Called every physics step after the autoflight and before
   * the flight model: it writes the controls while `flying` and applies instructor holds even when not.
   */
  copilot: StepController | null = null;
  /** A scripted flight's terminal state holds at a physics-step boundary, including during run=. */
  stepHold: (() => boolean) | null = null;
  /**
   * Carburettor icing (the realism switch, ctx.carbIcing): while false the flight model meets dry air (no
   * moisture, so no carburettor ice). Default true.
   */
  carbIcing = true;
  /**
   * Hail damage of this flight (sim/weather/hailDamage.ts): advanced every HAIL_DAMAGE_DT_S of simulation time from
   * the storm cells' hail at the aircraft, applied to the flight model's leading edges (setAirframeDamage), reset by
   * resetTo and restored from the snapshot.
   */
  readonly hailDamage = new HailDamage();
  /**
   * The STAB ASSIST sim aid (src/sim/rotorcraft/stabilityAssist.ts) of a type whose input profile has one (the Bo 105),
   * else null: no other type runs any of it. It acts in the physics step, after the autoflight and the copilot.
   */
  stabilityAssist: StabilityAssist | null;
  /** Whether the STAB ASSIST is switched on. The Simulator links it to the input module's Shift+A toggle; headless runs
   *  get the type's default. */
  stabilityAssistOn: () => boolean;

  private readonly weather: WeatherSettings;
  /** The storm cells at the aircraft for the damage (its own selection: nothing else's queries change it). */
  private readonly damageField = new StormField();
  private readonly damagePrecip = emptyLocalPrecip();
  private lastDamageT = 0;
  private nextDamageT = HAIL_DAMAGE_DT_S;
  private readonly events: EventBus | undefined;
  /** `env` without its moisture: what the flight model steps in while carburettor icing is off. */
  private readonly dryEnv: Environment;
  private readonly gearEvents = new GearEvents();
  private readonly emitGear = (kind: 'unlock' | 'downLocked' | 'up', leg: 0 | 1 | 2): void => this.events?.emit('gear', { kind, leg });
  private accumulator = 0;
  private wasCrashed = false;
  private readonly prevPos: Vec3 = v3.zero();
  private readonly prevQuat: Quat = quat.identity();
  private alpha = 1;
  /** Current step size, s: stepSize, or 1 / COARSE_RATE during accelerated airborne flight. */
  private h: number;

  /** Control-gyro configuration and the half-P hook, added to every InitialConditions this passes to fm.reset. */
  private readonly rotorcraftConfig: 'amcs' | 'ics' | undefined;
  private readonly forceHalfPHop: boolean;
  /** The type's own STAB ASSIST default the constructor (or setAircraft) installed as stabilityAssistOn; a swap
   *  replaces stabilityAssistOn only while it is still this one (the Simulator links its own, type-independent). */
  private defaultAssistOn: () => boolean;
  constructor(opts: SimPhysicsOptions) {
    this.rotorcraftConfig = opts.rotorcraftConfig;
    this.forceHalfPHop = opts.forceHalfPHop === true;
    this.events = opts.events;
    this.weather = opts.weather;
    this.controls = opts.controls ?? defaultControls(opts.aircraft);
    this.env = createWorldEnvironment(opts.weather);
    this.dryEnv = Object.assign(Object.create(this.env) as Environment, { moisture: undefined });
    this.fm = opts.aircraft ? createFlightModelFor(opts.aircraft) : createFlightModel();
    const def = (this.definition = this.fm.definition);
    this.autoflight = buildAutoflight(def);
    this.stepSize = 1 / this.fm.physicsRate;
    this.h = this.stepSize;
    this.renderState = copyInto({} as AircraftState, this.fm.state);
    const assist = def.input.stabilityAssist;
    this.stabilityAssist = assist ? new StabilityAssist(assist) : null;
    this.stabilityAssistOn = this.defaultAssistOn = () => assist?.default === true;
  }

  get state(): AircraftState {
    return this.fm.state;
  }

  /** `ic` with the control-gyro configuration and the half-P hook of this run (unchanged when neither is set). */
  /**
   * SimProfile.hoverIntoWind (the Bo 105): an airborne start at zero airspeed is turned into the wind at its start point
   * and time (the air mass's horizontal velocity there, the boundary layer, gust and turbulence included, which fm.reset
   * adds to the trimmed air velocity) and trimmed at that airspeed, so its ground speed starts at zero. The time is 0: a
   * reset restarts the clock at 0 and fm.reset samples the wind at 0 too, so a hover start made late in a session faces
   * the wind its trim is made in (tests/rotorcraft/bo105KeyTransitions: a second start after 60 s of gusts). Any other start,
   * calm air or another type: unchanged. resetTo only: a restore (restore()) keeps the saved heading and velocity. On the
   * Bo 105 the app's only airborne zero-airspeed start is the hover scenario (hover=1; the demonstrations are the R22's,
   * no Flight School lesson flies the Bo 105).
   */
  private hoverIntoWind(ic: InitialConditions): InitialConditions {
    if (!this.definition.sim.hoverIntoWind || ic.onGround || ic.airspeed > HOVER_START_TAS) return ic;
    const w = this.env.wind(ic.position, 0), speed = Math.hypot(w.x, w.y);
    if (!(speed > HOVER_START_TAS)) return ic;
    // The air passes the aircraft at -wind: the nose points where the wind comes from.
    return { ...ic, heading: Math.atan2(-w.y, -w.x), airspeed: speed };
  }

  private withRotorcraftOptions(ic: InitialConditions): InitialConditions {
    if (!this.rotorcraftConfig && !this.forceHalfPHop) return ic;
    return { ...ic, ...(this.rotorcraftConfig ? { rotorcraftConfig: this.rotorcraftConfig } : {}),
      ...(this.forceHalfPHop ? { forceHalfPHop: true } : {}) };
  }

  /** Simulation time of the rendered state, s (resets to 0 with the scenario). */
  get time(): number {
    return this.fm.state.time + (this.alpha - 1) * this.h;
  }

  /**
   * Put the aircraft at a scenario's start. ctx.controls is initialised from the flight model's trimmed
   * controls (plus the scenario's switch settings), so nothing jumps on the first step.
   */
  reset(id: ScenarioId, weather?: WeatherSettings): Scenario {
    return this.resetTo(buildScenario(id, this.env, this.definition), weather);
  }

  /**
   * Put the aircraft at any Scenario's start: one of the five free-flight scenarios (reset), a Flight School
   * start (starts.ts buildStart) or a Career placement (src/career/placement.ts). Applies the scenario's exact
   * `loading` when it has one (the Career's), else its payload (default 'typical'), then its fuel and switches, and
   * for an unusual-attitude start rotates the trimmed aircraft to the requested attitude with the airspeed
   * kept along the nose. The copilot, if any, is left to its owner (TrainingSystem). The clock restarts at 0;
   * `weather`'s explicit storm cells are re-anchored to it (weatherPresets.reanchorStorms) so they stay where they
   * are. Derived cells (physics/weather/stormField.ts) run on the weather's timeOfDay and dayOfYear, which a reset
   * leaves, so they do not move either.
   */
  resetTo(sc: Scenario, weather?: WeatherSettings): Scenario {
    const tOld = this.time;
    this.scenario = sc;
    if (sc.loading) this.fm.setLoading(sc.loading);
    else this.applyLoading(sc.payload ?? 'typical');
    // A new flight: no hail damage (before the reset, whose trim uses the aerodynamics).
    this.hailDamage.reset();
    this.fm.setAirframeDamage(0);
    // The wind field restarts before hoverIntoWind samples it (fm.reset restarts it again): the start meets the
    // current weather's air, not a fade from the weather flown before.
    (this.env as Partial<SimEnvironment>).windField?.reset();
    this.fm.reset(this.withRotorcraftOptions(this.hoverIntoWind(sc.ic)), this.env);
    if (sc.attitude) this.rotateTo(sc.attitude.pitch, sc.attitude.roll);
    const c = this.controls;
    const trim = this.fm.trimControls;
    copyControls(c, trim);
    applyControls(c, sc.controls ?? {});
    c.starter = false;
    if (weather && c.lights.panel > NIGHT_PANEL_LIGHT && -sunDirectionNED(weather.timeOfDay, weather.dayOfYear).z < NIGHT_SUN_SIN) c.lights.panel = NIGHT_PANEL_LIGHT;
    if (this.definition.input.threePositionClutch) {
      if (sc.controls?.rotorClutchCommand !== undefined) c.rotorClutchCommand = sc.controls.rotorClutchCommand;
      else if (sc.controls?.rotorClutch !== undefined) c.rotorClutchCommand = sc.controls.rotorClutch ? 'engage' : 'release';
      c.rotorClutchGuardOpen = sc.controls?.rotorClutchGuardOpen ?? c.rotorClutchCommand !== 'engage';
      c.cyclicTrimPitch = c.cyclicTrimRoll = 0; c.lampTestId = undefined;
    }
    if (c.fuelPrime !== undefined) c.fuelPrime = false;
    c.dgAlign = false;
    c.kollsmanHpa = weather?.qnhHpa ?? c.kollsmanHpa;
    const hdgDeg = (this.fm.state.heading * 180) / Math.PI;
    c.headingBugDeg = ((Math.round(hdgDeg) % 360) + 360) % 360;
    c.obsDeg = 70;
    // fm.reset() computed the electrical state with its own default switches (master on); until the first
    // step runs, make it agree with the scenario's switches (cold and dark = dead bus).
    if (!c.masterBattery) {
      const e = this.fm.state.electrical;
      e.busVoltage = 0;
      e.alternatorAmps = 0;
      e.batteryAmps = 0;
    }
    this.accumulator = 0;
    this.steps = 0;
    this.lastAdvance = 0;
    this.budgetLimited = false;
    this.setRate(1 / this.stepSize);
    this.syncDamageClock();
    this.wasCrashed = false;
    this.gearEvents.sync(this.fm.state.gear);
    this.autoflight.disengage();
    if (this.autoflightOnReset || sc.engageAutoflight) this.autoflight.engage(sc.autoflight, this.fm.state, c);
    this.stabilityAssist?.newFlight();
    this.snapshot();
    this.alpha = 1;
    this.publishRenderState();
    if (weather) reanchorStorms(weather, tOld, this.time);
    return sc;
  }

  /**
   * Set the payload before a reset (the flight model rebuilds its mass properties from it in reset()).
   * 'typical' is the flight model's default (C172S: front seats plus 40 kg of baggage, CG ~28 % MAC).
   * 'forward' is the loading the inertia is given for, on the C172S the two front-seat occupants alone, which
   * with full fuel balances at the reference point (25 % MAC): near the forward limit, where the stall is benign
   * (Flight School stalls).
   */
  private applyLoading(kind: 'forward' | 'typical' | 'maxGross'): void {
    const m = this.definition.mass;
    this.fm.setLoading(kind === 'forward' ? m.inertiaLoading : kind === 'maxGross' ? m.loadings.maxGross : m.loadings.typical);
  }

  /**
   * Rotate the (just trimmed) aircraft to a pitch and bank at its present heading, keeping its airspeed along
   * the new nose direction and zero body rates (the flight model's setKinematics, as in restore()).
   */
  private rotateTo(pitch: number, roll: number): void {
    const s = this.fm.state;
    const q = quat.fromEuler(roll, pitch, s.heading);
    const tas = Math.max(s.tas, 1);
    const air = quat.rotate(q, { x: tas, y: 0, z: 0 });
    const wind = this.env.wind(s.position, 0);
    this.fm.setKinematics({ position: { ...s.position }, orientation: q, velocity: v3.add(air, wind), angularVelocity: v3.zero() });
  }

  /**
   * The flight as a resume snapshot (resume.ts). `view` adds what the shell owns (weather, camera, quality).
   * Uses the flight model's stepped state, not the interpolated render state.
   */
  captureSnapshot(view: { weather: WeatherSettings; cameraMode: CameraMode; quality: QualityLevel; renderScale: number | null; resume: boolean; now?: number }): FlightSnapshot {
    const s = this.fm.state;
    const systems = this.fm.captureSystems();
    const e0 = systems.engines[0];
    const snap: FlightSnapshot = {
      schema: SNAPSHOT_SCHEMA,
      aircraft: this.definition.id,
      savedAt: view.now ?? Date.now(),
      resume: view.resume,
      scenario: this.scenario.id,
      simTime: s.time,
      body: {
        position: { ...s.position },
        velocity: { ...s.velocity },
        orientation: { ...s.orientation },
        angularVelocity: { ...s.angularVelocity },
      },
      // The schema-2 fields: engine 0, the two-tank view, the battery and the surfaces.
      engine: { running: s.engine.running, rpm: e0.rpm, egt: e0.egt, cht: e0.cht, oilTemp: e0.oilTemp, oilPressure: e0.oilPressure },
      fuel: { left: s.fuel.left, right: s.fuel.right },
      batteryCharge: s.electrical.batteryCharge,
      surfaces: { ...systems.surfaces },
      systems,
      controls: cloneControls(this.controls),
      weather: { ...view.weather },
      cameraMode: view.cameraMode,
      quality: view.quality,
      renderScale: view.renderScale,
      autoflight: this.autoflight.exportState(),
      damage: this.captureDamage(),
      status: { onGround: s.onGround, crashed: s.crashed, groundSpeed: s.groundSpeed, altitudeMSL: s.altitudeMSL, heading: s.heading, ias: s.ias },
    };
    // `start` (spec 6.1): the lesson start the last reset came from, when it came from one.
    if (this.scenario.start) snap.start = JSON.parse(JSON.stringify(this.scenario.start)) as StartSpec;
    // The STAB ASSIST's datums (a type with one), so a restore goes on with the same series term.
    if (this.stabilityAssist) snap.assist = this.stabilityAssist.exportState();
    return snap;
  }

  /** The snapshot's damage block: the hail damage, and the landing damage of a type with damage limits (`landing`). */
  private captureDamage(): FlightSnapshot['damage'] {
    const d: NonNullable<FlightSnapshot['damage']> = this.hailDamage.capture();
    const landing = this.fm.captureDamage();
    if (landing && landing.events.length > 0) d.landing = landing;
    return d;
  }

  /**
   * Continue a saved flight. The flight model's own API only: reset() into a nearby trimmed condition (sets
   * up the environment, mass and lag states), then the systems (powerplant, tanks, battery, surfaces), the
   * model clock, the exact rigid-body state (setKinematics), the pilot's controls and the autoflight. The caller
   * restores the weather first (it is shared with the environment). The scenario becomes the snapshot's, so a
   * restart goes back to it. Throws for a snapshot of another type (the shell never hands one over).
   *
   * `loading` (Career addition, docs/career.md "Persistence, boot and reloads"): the payload of a resumed Career
   * leg (the career store's `active.loading`; the snapshot carries none). It is staged with `fm.setLoading` before
   * the reset below and kept on the restored scenario (`this.scenario.loading`, for a caller that re-runs
   * resetTo(physics.scenario)); a plain reset(id) still applies the named loading. Without it the mass model keeps
   * whatever loading it holds (at boot the definition's default), exactly as before.
   */
  restore(snap: FlightSnapshot, loading?: LoadingRequest): Scenario {
    const fm = this.fm;
    const def = this.definition;
    const aircraft = snap.aircraft ?? DEFAULT_AIRCRAFT_ID;
    if (aircraft !== def.id) throw new Error(`a snapshot of the ${aircraft} cannot be restored into the ${def.id}`);
    if (loading) fm.setLoading(loading);
    const sys = snapshotSystems(snap);
    // A flight that started at a generated airfield restarts there.
    setStartField(snap.field ?? null);
    resetRadios();
    if (snap.com1) setCom(1, snap.com1);
    if (snap.com2) setCom(2, snap.com2);
    if (snap.nav1) setNav(1, snap.nav1);
    if (snap.nav2) setNav(2, snap.nav2);
    if (snap.mic) selectMic(snap.mic);
    if (snap.cdi) selectCdi(snap.cdi);
    const built = buildScenario(snap.scenario, this.env, def);
    const sc = loading ? { ...built, loading } : built;
    this.scenario = sc;
    const b = snap.body;
    const v = b.velocity;
    const speed = Math.hypot(v.x, v.y, v.z);
    const onGround = snap.status.onGround;
    let fuel = 0;
    let capacity = 0;
    for (const q of sys.tanks) fuel += q;
    for (const q of fm.powerplant.tankCapacities) capacity += q;
    const restoreSpeeds = def.sim.scenario;
    const ic: InitialConditions = {
      position: { ...b.position },
      heading: snap.status.heading,
      // Trimmed near the saved condition so the reset's solve converges quickly; replaced below anyway.
      airspeed: Math.max(restoreSpeeds.restoreMinTas, speed),
      onGround,
      engineRunning: sys.engines[0].running,
      fuelFraction: Math.min(1, Math.max(0, fuel / capacity)),
      flaps: snap.controls.flaps,
      flightPathAngle: onGround || speed < 1 ? 0 : Math.max(-0.2, Math.min(0.2, Math.asin(Math.max(-1, Math.min(1, -v.z / speed))))),
    };
    if (def.engineCount > 1) {
      ic.engineRunning = sys.engines.some((e) => e.running);
      ic.enginesRunning = sys.engines.map((e) => e.running);
      ic.feathered = sys.engines.map((e) => e.featherLatched);
    }
    if (def.geometry.gear.retractable) ic.gearDown = sys.gear.extension.every((x) => x > 0.5);
    // The hail damage as saved (none in a snapshot before schema 5), before the reset's trim.
    this.hailDamage.restore(snap.damage);
    fm.setAirframeDamage(this.hailDamage.state.leadingEdge, this.hailDamage.state.rotor);
    // The saved control-gyro configuration wins over the URL's (the restored state carries it too).
    const savedConfig = sys.rotorcraft?.controlGyro?.mode;
    Object.assign(ic, this.withRotorcraftOptions(ic), savedConfig ? { rotorcraftConfig: savedConfig } : {});
    try {
      fm.reset(ic, this.env);
    } catch {
      fm.reset({ ...ic, flightPathAngle: 0, airspeed: restoreSpeeds.restoreFallbackTas }, this.env);
    }
    // Pilot controls exactly as saved (momentary switches released), over the type's defaults (a snapshot of an
    // older schema lacks the newer levers).
    const c = this.controls;
    copyControls(c, defaultControls(def));
    applyControls(c, snap.controls);
    c.starter = false;
    // The STAB ASSIST's pedal follow-up of the saved frame was handed over before the save (the input module's pedal
    // centre); a snapshot taken between the physics step and the input frame must not move the centre again.
    if (c.pedalFollowUp !== undefined) c.pedalFollowUp = 0;
    if (def.input.threePositionClutch) {
      c.rotorClutchCommand = snap.controls.rotorClutchCommand ?? (snap.controls.rotorClutch ? 'engage' : 'release');
      c.rotorClutchGuardOpen = snap.controls.rotorClutchGuardOpen ?? c.rotorClutchCommand !== 'engage';
      c.cyclicTrimPitch = c.cyclicTrimRoll = 0; c.lampTestId = undefined;
    }
    if (c.fuelPrime !== undefined) c.fuelPrime = false;
    c.dgAlign = false;
    // Powerplant (shaft speeds, tanks, battery, temperatures) and the surfaces where they were (the flaps lag
    // their lever), the rudder pedal with them.
    fm.restoreSystems(sys, c, 0.5 * fm.state.airDensity * speed * speed);
    // The flight-model clock: the wind field (turbulence, gusts, thermals and their drift) is a function of
    // it, so the restored flight meets the same air.
    fm.setClock(snap.simTime);
    (this.env as Partial<SimEnvironment>).windField?.reset();
    // The exact rigid-body state (aerodynamic lags and tyre states restart from rest).
    fm.setKinematics({ position: b.position, orientation: b.orientation, velocity: b.velocity, angularVelocity: b.angularVelocity });
    // The landing damage as saved (folded legs, seized engines), AFTER setKinematics, which clears it.
    if (snap.damage?.landing) fm.restoreDamage(snap.damage.landing);
    // Until the first step republishes them, report the restored powerplant (the panel's gyros, the audio).
    const st = fm.state;
    for (let i = 0; i < sys.engines.length && i < st.engines.length; i++) {
      const e = sys.engines[i];
      st.engines[i].running = e.running;
      st.engines[i].rpm = e.rpm;
      st.propellers[i].rpm = e.propRpm;
    }
    if (st.rotorcraft) {
      st.propeller.rpm = st.rotorcraft.rotorRpm;
      st.propeller.rotation = st.rotorcraft.azimuth;
      st.engine.propRpm = st.rotorcraft.rotorRpm;
    }
    st.time = snap.simTime;
    this.syncDamageClock();
    this.accumulator = 0;
    this.steps = 0;
    this.lastAdvance = 0;
    this.budgetLimited = false;
    this.setRate(1 / this.stepSize);
    this.wasCrashed = false;
    this.gearEvents.sync(st.gear);
    if (!def.rotorcraft) this.autoflight.importState(snap.autoflight);
    // The STAB ASSIST goes on from the saved datums; without them (an older snapshot) it captures afresh.
    if (snap.assist) this.stabilityAssist?.importState(snap.assist);
    else this.stabilityAssist?.newFlight();
    this.snapshot();
    this.alpha = 1;
    this.publishRenderState();
    return sc;
  }

  /**
   * Swap the type flown in place (the aircraft hot swap, sim/aircraftSwap.ts), keeping the flight. The new type's
   * flight model, autoflight and STAB ASSIST are built first; then resetTo(swapScenario(state, def, env)) trims it
   * at the old airspeed (clamped into its envelope) and flight path with its 'typical' payload, the old fuel
   * fraction and the switch preset of the phase; then the old rigid-body state is put back exactly (setKinematics,
   * as restore() does): in the air position, attitude, velocity and body rates; on the ground the new type stands on
   * its own wheels or skids at the old north/east and heading, given the old ground velocity and yaw rate (and, from
   * one aeroplane to another, the old throttle and brakes). The clock continues from the old one (no storm
   * re-anchoring; the hail damage starts afresh with the new airframe). The same objects stay: `controls` (its
   * content becomes the new type's, keys the type lacks deleted, the altimeter setting, heading bug, OBS and panel
   * dimmer kept), `renderState` (stale keys and array entries removed), `env`, `events`, the weather, `hailDamage`;
   * the COM/NAV radios live in their own module and are untouched. The autoflight is re-engaged in the air (holding
   * what it finds) when it was engaged before.
   *
   * `state`: the flight to keep, default this one's now (captureSwapState). Returns the notes for the pilot (what was
   * clamped). Throws when the new type cannot be built or trimmed, leaving the old aircraft flying as it was.
   */
  setAircraft(def: AircraftDefinition, state: SwapState = captureSwapState(this)): string[] {
    // Everything of the new type is built before anything of the old one is touched.
    const fm = createFlightModelFor(def);
    const autoflight = buildAutoflight(def);
    const assist = def.input.stabilityAssist;
    const stabilityAssist = assist ? new StabilityAssist(assist) : null;
    const { scenario: sc, notes } = swapScenario(state, def, this.env);
    const position = { ...state.position };
    if (!sc.ic.onGround) {
      // Never below the new type's own gear at rest (a helicopter hovering low would put an aeroplane's wheels in the ground).
      const lowest = -(this.env.groundElevation(position.x, position.y) + def.geometry.restHeight);
      if (position.z > lowest) {
        position.z = sc.ic.position.z = lowest;
        notes.push(`raised to the ${def.shortName}'s wheel height`);
      }
    }
    const old = {
      fm: this.fm, definition: this.definition, autoflight: this.autoflight, stabilityAssist: this.stabilityAssist,
      stepSize: this.stepSize, h: this.h, scenario: this.scenario, assistOn: this.stabilityAssistOn,
      defaultAssistOn: this.defaultAssistOn, steps: this.steps, controls: cloneControls(this.controls),
      damage: this.hailDamage.capture(),
    };
    this.fm = fm;
    this.definition = def;
    this.autoflight = autoflight;
    this.stabilityAssist = stabilityAssist;
    this.stepSize = 1 / fm.physicsRate;
    this.h = this.stepSize;
    const assistOn = (): boolean => assist?.default === true;
    if (this.stabilityAssistOn === this.defaultAssistOn) this.stabilityAssistOn = assistOn;
    this.defaultAssistOn = assistOn;
    try {
      try {
        this.resetTo(sc);
      } catch {
        // As restore(): a trim that does not solve is made level at the type's fallback speed.
        this.resetTo({ ...sc, ic: { ...sc.ic, flightPathAngle: 0, airspeed: def.sim.scenario.restoreFallbackTas } });
      }
    } catch (err) {
      // Back to the old aircraft, which nothing above has stepped or reset.
      this.fm = old.fm;
      this.definition = old.definition;
      this.autoflight = old.autoflight;
      this.stabilityAssist = old.stabilityAssist;
      this.stepSize = old.stepSize;
      this.h = old.h;
      this.scenario = old.scenario;
      this.stabilityAssistOn = old.assistOn;
      this.defaultAssistOn = old.defaultAssistOn;
      this.steps = old.steps;
      pruneTo(this.controls, old.controls);
      copyControls(this.controls, old.controls);
      this.hailDamage.restore(old.damage);
      this.finishSwap();
      throw err;
    }
    const c = this.controls;
    // The controls are the new type's: keys it does not have (a helicopter's collective and clutch, a primer) go.
    const keys = new Set([...Object.keys(fm.trimControls), ...Object.keys(defaultControls(def)), ...Object.keys(sc.controls ?? {})]);
    for (const k of Object.keys(c)) if (!keys.has(k)) delete (c as unknown as Record<string, unknown>)[k];
    // ... but the knobs are the pilot's.
    c.kollsmanHpa = state.knobs.kollsmanHpa;
    c.headingBugDeg = state.knobs.headingBugDeg;
    c.obsDeg = state.knobs.obsDeg;
    c.lights.panel = state.knobs.panelLight;
    // The old clock (the wind field is a function of it; its advection restarts as restore() restarts it).
    fm.setClock(state.time);
    (this.env as Partial<SimEnvironment>).windField?.reset();
    const st = fm.state;
    const moving = state.groundSpeed > SWAP_STILL_SPEED;
    if (!sc.ic.onGround) {
      fm.setKinematics({ position, orientation: state.orientation, velocity: state.velocity, angularVelocity: state.angularVelocity });
    } else if (moving) {
      const v = state.velocity;
      fm.setKinematics({ position: { ...st.position }, orientation: { ...st.orientation }, velocity: { x: v.x, y: v.y, z: 0 },
        angularVelocity: { x: 0, y: 0, z: state.angularVelocity.z } });
    }
    st.time = state.time;
    if (sc.ic.onGround && !def.rotorcraft) {
      if (!state.rotorcraft) {
        // Aeroplane to aeroplane: the pilot's hand stays on the throttle and the toes on the brakes.
        if (state.engineRunning) c.throttle = state.throttle;
        c.brakeLeft = state.brakeLeft;
        c.brakeRight = state.brakeRight;
        c.parkingBrake = state.parkingBrake && !moving;
      } else c.parkingBrake = !moving;
    }
    this.steps = old.steps;
    this.autoflight.disengage();
    if (state.autoflightEngaged && !sc.ic.onGround) this.setAutoflight(true);
    this.stabilityAssist?.newFlight();
    this.finishSwap();
    return notes;
  }

  /** The bookkeeping after setAircraft put a flight model in place (the new one, or the old one back). */
  private finishSwap(): void {
    this.syncDamageClock();
    this.accumulator = 0;
    this.lastAdvance = 0;
    this.budgetLimited = false;
    this.wasCrashed = this.fm.state.crashed;
    this.gearEvents.sync(this.fm.state.gear);
    this.snapshot();
    this.alpha = 1;
    this.publishRenderState();
    pruneTo(this.renderState, this.fm.state);
  }

  /** Engage (true) or disengage the autoflight; engaging mid-flight holds the current heading/altitude/speed. */
  setAutoflight(on: boolean, useScenarioPlan = false): void {
    // The hold starts from the controls the rotor flew, not a STAB ASSIST keyboard command (StabilityAssist.handOver).
    if (on && !this.autoflight.engaged) this.stabilityAssist?.handOver(this.fm.state, this.controls);
    if (!on) this.autoflight.disengage();
    else if (useScenarioPlan) this.autoflight.engage(this.scenario.autoflight, this.fm.state, this.controls);
    else this.autoflight.engageHere(this.fm.state, this.controls);
  }

  /**
   * Advance by a frame's worth of (already time-scaled) simulated time; returns the number of steps run.
   * `budgetMs` bounds the CPU time spent on steps: past it the backlog is dropped (see TIME ACCELERATION).
   */
  advance(simDt: number, timeScale = 1, budgetMs = Infinity): number {
    const t0 = this.time;
    this.budgetLimited = false;
    if (!(simDt > 0)) {
      this.publishRenderState();
      this.lastAdvance = 0;
      return 0;
    }
    const cap = MAX_FRAME_SIM * Math.max(1, timeScale);
    this.accumulator = Math.min(this.accumulator + simDt, cap);
    const start = budgetMs < Infinity ? performance.now() : 0;
    let n = 0;
    for (;;) {
      if (this.stepHold?.()) { this.accumulator = 0; break; }
      this.chooseRate(timeScale);
      if (this.accumulator < this.h) break;
      this.accumulator -= this.h;
      this.stepOnce();
      n++;
      if (budgetMs < Infinity && this.accumulator >= this.h && performance.now() - start > budgetMs) {
        // Out of time: keep only the sub-step remainder (for interpolation) and drop the rest.
        this.accumulator %= this.h;
        this.budgetLimited = true;
        break;
      }
    }
    this.alpha = this.stepHold?.() ? 1 : this.accumulator / this.h;
    this.publishRenderState();
    this.lastAdvance = Math.max(0, this.time - t0);
    return n;
  }

  /** Run `seconds` of simulation now, in whole fixed (full-rate) steps, without interpolation. Returns steps run. */
  step(seconds: number): number {
    const t0 = this.time;
    this.setRate(1 / this.stepSize);
    const n = Math.max(0, Math.round(seconds / this.stepSize));
    let done = 0;
    for (; done < n && !this.stepHold?.(); done++) this.stepOnce();
    this.accumulator = 0;
    this.alpha = 1;
    this.publishRenderState();
    this.lastAdvance = Math.max(0, this.time - t0);
    return done;
  }

  /** Full rate, or COARSE_RATE when accelerated and well clear of the ground. Changes only between steps. */
  private chooseRate(timeScale: number): void {
    const s = this.fm.state;
    const coarse =
      !this.definition.rotorcraft && timeScale > COARSE_TIME_SCALE && !s.onGround && !s.crashed && s.altitudeAGL > COARSE_MIN_AGL && !s.wheels.some((w) => w.onGround);
    const rate = coarse ? Math.min(timeScale > 8 ? COARSE_RATE / 2 : COARSE_RATE, 1 / this.stepSize) : 1 / this.stepSize;
    if (Math.abs(1 / this.h - rate) > 1e-9) {
      // Keep the interpolation fraction when switching (the accumulator is in seconds).
      this.setRate(rate);
    }
  }

  private setRate(rate: number): void {
    this.fm.setPhysicsRate(rate);
    this.h = 1 / rate;
  }

  /**
   * Repair the aircraft where it is without restarting the scenario: the landing damage and the hail damage cleared,
   * seized engines freed (AircraftFlightModel.repair). On the ground it is stood back on its wheels at rest with the
   * parking brake set; in the air the flight goes on. Returns which, or null with nothing to repair.
   */
  repair(): 'air' | 'ground' | null {
    const h = this.hailDamage.state;
    const hail = h.leadingEdge > 0 || h.windscreen > 0 || h.rotor > 0;
    const done = this.fm.repair();
    if (!done && !hail) return null;
    if (hail) {
      this.hailDamage.restore(undefined);
      this.fm.setAirframeDamage(0, 0);
    }
    if (done === 'ground') {
      this.controls.parkingBrake = true;
      if (this.fm.state.gear.retractable) this.controls.gearLever = 'down';
      this.gearEvents.sync(this.fm.state.gear);
    }
    this.accumulator = 0;
    this.wasCrashed = this.fm.state.crashed;
    this.snapshot();
    this.alpha = 1;
    this.publishRenderState();
    return done ?? 'air';
  }

  /** Put the flight model's state back into renderState, whole (after a replay wrote recorded states into it). */
  refreshRenderState(): void {
    this.alpha = 1;
    this.publishRenderState();
    pruneTo(this.renderState, this.fm.state);
  }

  private snapshot(): void {
    const s = this.fm.state;
    Object.assign(this.prevPos, s.position);
    Object.assign(this.prevQuat, s.orientation);
  }

  private stepOnce(): void {
    this.snapshot();
    this.autoflight.update(this.h, this.fm.state, this.controls);
    // The instructor-pilot: every step (it applies holds even while the student flies).
    const copilot = this.copilot;
    copilot?.update(this.h, this.fm.state, this.controls);
    // Feet off the pedals: the rudder floats and the nosewheel follows it (the input module decides; the
    // autoflight and the copilot always have their feet on the pedals).
    this.fm.rudderFree = !!this.controls.feetOffRudder && !this.autoflight.engaged && !copilot?.flying;
    // The STAB ASSIST's series term rides on the controls for this step only (after() restores the pilot's).
    const assist = this.stabilityAssist;
    assist?.before(this.h, this.fm.state, this.controls, this.stabilityAssistOn() && !this.autoflight.engaged && !copilot?.flying);
    this.fm.step(this.h, this.controls, this.carbIcing ? this.env : this.dryEnv);
    assist?.after(this.controls);
    this.steps++;
    if (this.fm.state.time >= this.nextDamageT) this.updateHailDamage();
    const s = this.fm.state;
    const ev = this.events;
    if (ev) {
      for (const t of this.fm.touchdowns) ev.emit('touchdown', { wheel: t.wheel, sinkRate: t.sinkRate });
      if (s.crashed && !this.wasCrashed) ev.emit('crash', { reason: s.crashReason });
      this.gearEvents.update(s.gear, this.emitGear);
    }
    // Landing damage (physics/damage.ts): one 'damage' event per new item; disabling damage (a collapsed leg, a
    // stopped engine, a belly slide) takes the autoflight off, as a crash ends its control (autoflight.ts ignores a
    // crashed aircraft; it is disengaged here instead, the autoflight left as it is).
    const damage = this.fm.damageEvents;
    for (const e of damage) {
      if (e.severity === 'disabling' && this.autoflight.engaged) this.autoflight.disengage();
      ev?.emit('damage', { item: e.item, severity: e.severity, text: e.text });
    }
    this.wasCrashed = s.crashed;
  }

  /** The damage clock after a reset or a restore: the next update one interval on from the flight-model clock. */
  private syncDamageClock(): void {
    const t = this.fm.state.time;
    this.lastDamageT = t;
    this.nextDamageT = (Math.floor(t / HAIL_DAMAGE_DT_S) + 1) * HAIL_DAMAGE_DT_S;
  }

  /**
   * The hail damage over the interval since the last update: the storm cells' hail at the aircraft
   * (stormPrecip.ts localPrecipAt) on the airframe (HailDamage.update), and the dents into the flight model when a
   * level changed. Without storm cells at the aircraft nothing is sampled (stratiform precipitation has no hail).
   */
  private updateHailDamage(): void {
    const s = this.fm.state;
    const t = s.time;
    const dt = t - this.lastDamageT;
    this.lastDamageT = t;
    this.nextDamageT = (Math.floor(t / HAIL_DAMAGE_DT_S) + 1) * HAIL_DAMAGE_DT_S;
    const w = this.weather;
    const north = s.position.x, east = s.position.y;
    const cells = this.damageField.select(w, t, north, east);
    if (cells.length === 0) return;
    const p = localPrecipAt(w, cells, t, this.damageField.convective(w).capeJkg, north, east, s.altitudeMSL, this.damagePrecip);
    // A helicopter's main-rotor blade speed at the damage station (0 without a rotor or with it stopped).
    const rotor = this.definition.rotorcraft;
    const blade = rotor && s.rotorcraft ? s.rotorcraft.omega * ROTOR_STATION * rotor.main.radius : 0;
    const d = this.hailDamage;
    if (d.update(p, s.tas, s.alpha, s.beta, s.orientation, t, dt, s.airDensity, blade)) this.fm.setAirframeDamage(d.state.leadingEdge, d.state.rotor);
  }

  /** Copy the flight model's state into renderState, interpolating the pose by the accumulator fraction. */
  private publishRenderState(): void {
    const r = copyInto(this.renderState, this.fm.state);
    // copyInto never shortens an array: the landing-damage events a reset or restore cleared go here.
    const damage = this.fm.state.damage;
    if (damage && r.damage) r.damage.events.length = damage.events.length;
    const a = this.alpha;
    if (a < 1) {
      const p = this.prevPos;
      const c = this.fm.state.position;
      r.position.x = p.x + (c.x - p.x) * a;
      r.position.y = p.y + (c.y - p.y) * a;
      r.position.z = p.z + (c.z - p.z) * a;
      r.altitudeMSL = -r.position.z;
      r.altitudeAGL += r.altitudeMSL - this.fm.state.altitudeMSL;
      slerpInto(r.orientation, this.prevQuat, this.fm.state.orientation, a);
      r.time = this.time;
    }
  }
}

/** Spherical interpolation of unit quaternions {w, x, y, z}, shortest arc. */
function slerpInto(out: Quat, a: Quat, b: Quat, t: number): void {
  let bw = b.w, bx = b.x, by = b.y, bz = b.z;
  let cos = a.w * bw + a.x * bx + a.y * by + a.z * bz;
  if (cos < 0) {
    cos = -cos;
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
  }
  let k0 = 1 - t;
  let k1 = t;
  if (cos < 0.9995) {
    const th = Math.acos(cos);
    const s = Math.sin(th);
    k0 = Math.sin((1 - t) * th) / s;
    k1 = Math.sin(t * th) / s;
  }
  out.w = k0 * a.w + k1 * bw;
  out.x = k0 * a.x + k1 * bx;
  out.y = k0 * a.y + k1 * by;
  out.z = k0 * a.z + k1 * bz;
  const n = Math.hypot(out.w, out.x, out.y, out.z) || 1;
  out.w /= n;
  out.x /= n;
  out.y /= n;
  out.z /= n;
}
