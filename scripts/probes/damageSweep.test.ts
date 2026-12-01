// Probe: what the landing-damage model reports across arrival sink rate x pitch attitude, per type (full flight
// model, typical loading, flat ground, idle power, controls held at the approach trim).
import { it } from 'vitest';
import { DEG, quat, v3 } from '../../src/core/math';
import { C172S_DEFINITION } from '../../src/aircraft/c172s';
import { C152_DEFINITION } from '../../src/aircraft/c152';
import { PA38_DEFINITION } from '../../src/aircraft/pa38';
import { DA20_DEFINITION } from '../../src/aircraft/da20';
import { PA34_DEFINITION } from '../../src/aircraft/pa34';
import { C208_DEFINITION } from '../../src/aircraft/c208';
import { PC12_DEFINITION } from '../../src/aircraft/pc12';
import { BladeElementFlightModel } from '../../src/physics';
import { flatEnvironment } from '../../tests/fdm/helpers';

const TYPES = { C172S: C172S_DEFINITION, C152: C152_DEFINITION, PA38: PA38_DEFINITION, DA20: DA20_DEFINITION, PA34: PA34_DEFINITION, C208: C208_DEFINITION, PC12: PC12_DEFINITION };
it('damage sweep', () => {
  const only = process.env.TYPES?.split(',');
  for (const [name, def] of Object.entries(TYPES)) {
    if (only && !only.includes(name)) continue;
    const fm = new BladeElementFlightModel(def);
    const env = flatEnvironment();
    const V = 1.2 * def.reference.vs0 * 0.5144 * Number(process.env.VK ?? 1);
    const d = def.gear().damage!;
    process.stdout.write("\n" + `\n== ${name}  V=${V.toFixed(1)} m/s  nose h/y/u ${d.legs[0].hardLoad}/${d.legs[0].yieldLoad}/${d.legs[0].ultimateLoad}  main ${d.legs[1].hardLoad}/${d.legs[1].yieldLoad}/${d.legs[1].ultimateLoad}`);
    for (const pitch of [6, 3, 0, -3]) {
      for (const sink of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]) {
        fm.reset({ position: { x: 0, y: 0, z: -(120 + 300) }, heading: 0, airspeed: V, onGround: false, engineRunning: true }, env);
        const controls = { ...fm.trimControls, throttle: 0 };
        fm.setKinematics({ position: { x: 0, y: 0, z: -(120 + def.geometry.restHeight + 0.15 + Math.max(0, Math.sin(-pitch * DEG)) * 2) }, orientation: quat.fromEuler(0, pitch * DEG, 0), velocity: { x: V, y: 0, z: sink }, angularVelocity: v3.zero() });
        const seen: string[] = [];
        let td = '', noseAt = '', over = 0, overHard = 0;
        for (let i = 0; i < 240 * 8; i++) {
          fm.step(1 / 240, controls, env);
          const st = fm.state;
          if (!td && st.wheels.some((w) => w.onGround)) td = `td vs=${(-st.verticalSpeed).toFixed(2)} th=${(st.pitch / DEG).toFixed(1)}`;
          if (!noseAt && st.wheels[0].onGround) noseAt = `nose t=${(i / 240).toFixed(2)} q=${(st.angularVelocity.y / DEG).toFixed(0)}dps V=${st.groundSpeed.toFixed(0)}`;
          if (st.wheels[0].load > d.legs[0].yieldLoad) over++;
          if (st.wheels[0].load > d.legs[0].hardLoad) overHard++;
          for (const e of fm.damageEvents) seen.push(`${e.severity[0]}:${e.text}`);
          if (st.crashed) break;
        }
        const s = fm.state;
        const pk = s.damage!.legs.map((l) => (l.peakLoad / 1000).toFixed(1)).join('/');
        process.stdout.write(`\npitch ${String(pitch).padStart(2)} sink ${sink.toFixed(1)}  ${td}  ${noseAt}  peak kN ${pk}  nose>hard ${Math.round(overHard / 0.24)}ms >yield ${Math.round(over / 0.24)}ms  ${s.crashed ? 'CRASH ' + s.crashReason : ''} ${seen.join(' | ')}`);
      }
    }
  }
}, 600000);
