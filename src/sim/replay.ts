// Instant replay: the last REPLAY_SECONDS of the flight as the renderer saw it, kept in a ring of state copies
// (FlightRecorder), and played back by the shell at the render layer (Simulator: the simulation held, the flight
// model, the autopilot, the damage record and the saved flight untouched; only what is drawn follows the recording).
// Recorded: the whole AircraftState the visuals, the cameras, the panel and the sound read (SimPhysics.renderState).
// Not recorded: the traffic, the weather and the time of day, which stand as they are while a replay runs.

import type { AircraftState } from '../core/types';
import { copyInto, pruneTo } from './SimPhysics';

/** How much of the flight is kept, s, and how often it is sampled, Hz. */
export const REPLAY_SECONDS = 90;
export const REPLAY_HZ = 30;
/** Playback speeds offered (the bar's chips; , and . step through them). */
export const REPLAY_SPEEDS = [0.25, 0.5, 1, 2] as const;

export class FlightRecorder {
  private readonly frames: (AircraftState | null)[];
  private readonly times: Float64Array;
  /** Index of the oldest frame and how many are held. */
  private head = 0;
  private count = 0;

  constructor(private readonly seconds = REPLAY_SECONDS, private readonly hz = REPLAY_HZ) {
    const n = Math.ceil(seconds * hz) + 1;
    this.frames = new Array<AircraftState | null>(n).fill(null);
    this.times = new Float64Array(n);
  }

  /** Forget the recording (a new flight, another aircraft: its states have another shape). */
  clear(): void {
    this.count = 0;
    this.head = 0;
    this.frames.fill(null);
  }

  /** Simulation time of the oldest and the newest frame, s (0 when empty). */
  get start(): number {
    return this.count ? this.times[this.head] : 0;
  }
  get end(): number {
    return this.count ? this.times[(this.head + this.count - 1) % this.frames.length] : 0;
  }
  get duration(): number {
    return this.end - this.start;
  }

  /** Keep `state` as of simulation time `t` (no more often than the sampling rate; time running back starts afresh). */
  record(state: AircraftState, t: number): void {
    if (this.count && t < this.end) this.clear();
    if (this.count && t - this.end < 1 / this.hz - 1e-6) return;
    const n = this.frames.length;
    let i: number;
    if (this.count < n) i = (this.head + this.count++) % n;
    else {
      i = this.head;
      this.head = (this.head + 1) % n;
    }
    const slot = this.frames[i] ?? ({} as AircraftState);
    copyInto(slot, state);
    pruneTo(slot, state);
    this.frames[i] = slot;
    this.times[i] = t;
  }

  /**
   * Write the recorded state at time `t` (clamped to the recording) into `into`: the frame at or before it, its
   * position and attitude carried on toward the next frame's. False when nothing is recorded.
   */
  sample(t: number, into: AircraftState): boolean {
    if (!this.count) return false;
    const n = this.frames.length;
    // The last frame at or before t.
    let lo = 0, hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.times[(this.head + mid) % n] <= t) lo = mid;
      else hi = mid - 1;
    }
    const ia = (this.head + lo) % n;
    const a = this.frames[ia]!;
    copyInto(into, a);
    pruneTo(into, a);
    if (lo + 1 >= this.count) return true;
    const ib = (this.head + lo + 1) % n;
    const b = this.frames[ib]!;
    const span = this.times[ib] - this.times[ia];
    const f = span > 0 ? Math.min(1, Math.max(0, (t - this.times[ia]) / span)) : 0;
    // (A jump - a repair, a teleport - is not blended across.)
    const jump = (b.position.x - a.position.x) ** 2 + (b.position.y - a.position.y) ** 2 + (b.position.z - a.position.z) ** 2 > (200 * Math.max(span, 1 / this.hz)) ** 2;
    if (f <= 0 || jump) return true;
    into.position.x = a.position.x + (b.position.x - a.position.x) * f;
    into.position.y = a.position.y + (b.position.y - a.position.y) * f;
    into.position.z = a.position.z + (b.position.z - a.position.z) * f;
    const qa = a.orientation, qb = b.orientation;
    const s = qa.w * qb.w + qa.x * qb.x + qa.y * qb.y + qa.z * qb.z < 0 ? -1 : 1;
    const w = qa.w + (s * qb.w - qa.w) * f, x = qa.x + (s * qb.x - qa.x) * f, y = qa.y + (s * qb.y - qa.y) * f, z = qa.z + (s * qb.z - qa.z) * f;
    const len = Math.hypot(w, x, y, z) || 1;
    into.orientation.w = w / len;
    into.orientation.x = x / len;
    into.orientation.y = y / len;
    into.orientation.z = z / len;
    return true;
  }
}
