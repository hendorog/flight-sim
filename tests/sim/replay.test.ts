// The instant replay's recorder (sim/replay.ts): a ring of state copies sampled no faster than its rate, read back
// by time with the pose carried between frames.
import { describe, expect, it } from 'vitest';
import type { AircraftState } from '../../src/core/types';
import { FlightRecorder } from '../../src/sim/replay';

const state = (x: number, events: string[] = []): AircraftState =>
  ({ position: { x, y: 0, z: -100 }, orientation: { w: 1, x: 0, y: 0, z: 0 }, ias: x, wheels: [{ load: x }], damage: { events: events.map((text) => ({ text })) } }) as unknown as AircraftState;

describe('FlightRecorder', () => {
  it('keeps the last seconds at its rate and reads them back by time', () => {
    const rec = new FlightRecorder(2, 10);
    const live = state(0);
    for (let i = 0; i <= 600; i++) {
      const t = i / 60;
      live.position.x = live.ias = t * 50;
      rec.record(live, t);
    }
    // Ten frames a second, the last two seconds of ten.
    expect(rec.end).toBeCloseTo(10, 1);
    expect(rec.duration).toBeGreaterThan(1.9);
    expect(rec.duration).toBeLessThan(2.2);
    const out = state(-1);
    expect(rec.sample(9.03, out)).toBe(true);
    // Position interpolated between frames; the rest is the frame at or before the time.
    expect(out.position.x).toBeCloseTo(9.03 * 50, 0);
    expect(out.ias).toBeLessThanOrEqual(9.03 * 50 + 1e-6);
    expect(out.ias).toBeGreaterThan(8.9 * 50);
    // Clamped to the recording at both ends.
    rec.sample(-5, out);
    expect(out.position.x).toBeCloseTo(rec.start * 50, 3);
    rec.sample(99, out);
    expect(out.position.x).toBeCloseTo(rec.end * 50, 3);
    // The live state was copied, not kept.
    live.position.x = 12345;
    rec.sample(99, out);
    expect(out.position.x).not.toBe(12345);
  });

  it('gives back shorter arrays as they were, does not blend across a jump, and starts afresh when time runs back', () => {
    const rec = new FlightRecorder(5, 10);
    rec.record(state(0, []), 0);
    rec.record(state(1, ['Hard landing']), 0.1);
    rec.record(state(5000, []), 0.2);
    const out = state(0, ['a', 'b', 'c']);
    rec.sample(0.05, out);
    expect(out.damage!.events).toHaveLength(0);
    rec.sample(0.1, out);
    expect(out.damage!.events).toHaveLength(1);
    rec.sample(0.15, out);
    expect(out.position.x).toBe(1);
    rec.record(state(7), 0.05);
    expect(rec.duration).toBe(0);
    expect(new FlightRecorder().sample(0, out)).toBe(false);
  });
});
