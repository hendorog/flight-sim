// Sculpted skins (sculpt.ts): surface nets of a distance field give a closed, outward-facing mesh on the surface.
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ellipsoid, meshSculpt, roundCone, Sculpt } from '../../src/world/fauna/sculpt';
import { openLoops } from './helpers/meshLoops';

describe('sculpt', () => {
  const field = new Sculpt([ellipsoid([0, 0, 0], [0.6, 0.4, 0.3], 1), roundCone([0.4, 0, 0], [1.2, 0.3, 0.1], 0.15, 0.05, 2, 0.1)]);
  const m = meshSculpt(field, [-0.8, -0.6, -0.5], [1.4, 0.6, 0.5], 0.04);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
  g.setIndex(new THREE.BufferAttribute(m.index, 1));

  it('is closed', () => {
    expect(openLoops(g).length).toBe(0);
  });
  it('lies on the surface and faces outward', () => {
    let off = 0;
    let inward = 0;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (let v = 0; v < m.positions.length / 3; v++) off = Math.max(off, Math.abs(field.eval(m.positions[v * 3], m.positions[v * 3 + 1], m.positions[v * 3 + 2])));
    for (let t = 0; t < m.index.length; t += 3) {
      a.fromArray(m.positions, m.index[t] * 3);
      b.fromArray(m.positions, m.index[t + 1] * 3);
      c.fromArray(m.positions, m.index[t + 2] * 3);
      const fn = b.clone().sub(a).cross(c.clone().sub(a));
      n.fromArray(m.normals, m.index[t] * 3);
      if (fn.dot(n) < 0) inward++;
    }
    expect(off).toBeLessThan(0.01);
    expect(inward / (m.index.length / 3)).toBeLessThan(0.01);
  });
  it('tags vertices by their nearest primitive', () => {
    const tags = new Set(m.tags);
    expect([...tags].sort()).toEqual([1, 2]);
  });
});
