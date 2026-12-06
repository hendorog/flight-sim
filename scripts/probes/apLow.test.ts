// Probe: the altitude hold flown down low (the old floor was the home runway + 150 m).
import { it } from 'vitest';
import { SimPhysics } from '../../src/sim/SimPhysics';
import { defaultWeather } from '../../src/core/types';
it('ap low hold', () => {
  const p = new SimPhysics({ weather: defaultWeather() });
  p.reset('cruise');
  p.setAutoflight(true);
  const s = p.state;
  const rwy = p.autoflight.runway.elevation;
  let line = `start alt ${s.altitudeMSL.toFixed(0)} m, AGL ${s.altitudeAGL.toFixed(0)} m, runway ${rwy.toFixed(0)} m, old floor ${(rwy + 150).toFixed(0)} m\n`;
  // Down to 60 m over the ground below, re-set every 20 s as the ground changes (T / Shift+T by hand).
  let minAgl = Infinity;
  for (let k = 0; k < 30; k++) {
    const want = s.altitudeMSL - s.altitudeAGL + 60;
    const target = p.autoflight.adjustAltitude(want - p.autoflight.targetAltitude);
    p.step(20);
    minAgl = Math.min(minAgl, s.altitudeAGL);
    if (k % 3 === 2 || s.crashed) line += `t ${(k + 1) * 20} s: target ${target.toFixed(0)} m (${(target - rwy).toFixed(0)} over the runway), alt ${s.altitudeMSL.toFixed(0)}, AGL ${s.altitudeAGL.toFixed(0)}, ias ${(s.ias / 0.5144).toFixed(0)} kt, engaged ${p.autoflight.engaged}${s.crashed ? ' CRASHED ' + s.crashReason : ''}\n`;
    if (s.crashed) break;
  }
  process.stdout.write(`\nAPLOW\n${line}min AGL ${minAgl.toFixed(0)} m\n`);
}, 600000);
