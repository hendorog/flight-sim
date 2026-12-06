// Probe: what the instant replay's recorder costs per recorded frame (30 a second) and per played-back frame.
import { it } from 'vitest';
import { defaultWeather } from '../../src/core/types';
import { SimPhysics } from '../../src/sim/SimPhysics';
import { FlightRecorder } from '../../src/sim/replay';
it('replay cost', () => {
  const p = new SimPhysics({ weather: defaultWeather() });
  p.reset('cruise');
  const rec = new FlightRecorder();
  const N = 6000;
  for (let i = 0; i < 3000; i++) rec.record(p.renderState, i / 30);
  let t0 = performance.now();
  for (let i = 0; i < N; i++) rec.record(p.renderState, 100 + i / 30);
  const recMs = (performance.now() - t0) / N;
  const out = JSON.parse(JSON.stringify(p.renderState));
  t0 = performance.now();
  for (let i = 0; i < N; i++) rec.sample(rec.start + (i / N) * rec.duration, out);
  const playMs = (performance.now() - t0) / N;
  process.stdout.write(`\nREPLAYCOST record ${(recMs * 1000).toFixed(1)} us/frame (x30/s = ${(recMs * 30).toFixed(3)} ms per second), sample ${(playMs * 1000).toFixed(1)} us/frame; state JSON ${JSON.stringify(p.renderState).length} bytes\n`);
}, 120000);
