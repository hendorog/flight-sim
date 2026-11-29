// Mesh topology helpers for the fauna tests: open boundary loops (edges used by one triangle).
import type { BufferGeometry } from 'three';

export interface OpenLoop {
  /** Largest vertex distance, m. */
  span: number;
  centroid: [number, number, number];
}

/** The open boundary loops of a geometry (welding positions to 0.1 mm), largest first. */
export function openLoops(g: BufferGeometry): OpenLoop[] {
  const p = g.getAttribute('position');
  const idx = g.getIndex()!;
  const key = new Map<string, number>();
  const weld: number[] = [];
  const pts: [number, number, number][] = [];
  for (let i = 0; i < p.count; i++) {
    const k = `${Math.round(p.getX(i) * 1e4)},${Math.round(p.getY(i) * 1e4)},${Math.round(p.getZ(i) * 1e4)}`;
    let w = key.get(k);
    if (w === undefined) {
      w = pts.length;
      key.set(k, w);
      pts.push([p.getX(i), p.getY(i), p.getZ(i)]);
    }
    weld.push(w);
  }
  const edges = new Map<string, number>();
  for (let t = 0; t < idx.count; t += 3) {
    const v = [weld[idx.getX(t)], weld[idx.getX(t + 1)], weld[idx.getX(t + 2)]];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    for (let e = 0; e < 3; e++) {
      const a = v[e];
      const b = v[(e + 1) % 3];
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      edges.set(k, (edges.get(k) ?? 0) + 1);
    }
  }
  // Boundary edges -> connected loops (union-find over their vertices).
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    while (parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const [k, n] of edges) {
    if (n !== 1) continue;
    const [a, b] = k.split(',').map(Number);
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    parent.set(find(a), find(b));
  }
  const loops = new Map<number, number[]>();
  for (const v of parent.keys()) {
    const r = find(v);
    if (!loops.has(r)) loops.set(r, []);
    loops.get(r)!.push(v);
  }
  const out: OpenLoop[] = [];
  for (const vs of loops.values()) {
    let s = 0;
    const c: [number, number, number] = [0, 0, 0];
    for (const a of vs) {
      for (let k = 0; k < 3; k++) c[k] += pts[a][k] / vs.length;
      for (const b of vs) s = Math.max(s, Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1], pts[a][2] - pts[b][2]));
    }
    out.push({ span: s, centroid: c });
  }
  return out.sort((a, b) => b.span - a.span);
}

