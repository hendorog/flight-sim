// Sculpted creature surfaces (Deep Time fauna, close-up tier): a body described as a signed distance field (SDF) of
// smoothly blended primitives (lofted trunks, round cones, ellipsoids) with carved features (eye sockets, nostrils),
// meshed once at build time with surface nets into one closed, organic skin. The lofts of rig.ts cannot make toes,
// claws, brow bosses or a lipped mouth; a distance field makes them by adding and carving shapes, and its surface is
// watertight by construction.
//
// Every primitive carries a region tag; a vertex takes the tag of the primitive nearest to it (before blending), and
// the species' attribute callback turns (position, normal, tag) into the rig attributes (bone, weight, limb
// coordinate, colour) exactly as for a loft vertex (RigMesh.addMesh).
//
// Meshing: a coarse pass marks the blocks of the grid that can hold surface (|d| bounded by the block diagonal),
// only those cells are sampled at full resolution, so a 3 cm skin over a 12 m animal costs ~1/30 of a full grid.
// Vertices are the mean of their cell's edge crossings, then projected onto the surface (Newton steps along the
// gradient) so ridges and creases stay crisp; normals are the field's gradient.
//
// Pure (three's vector types only), so node tests run it.

import * as THREE from 'three';

export type V3 = readonly [number, number, number];

/** One primitive of a sculpt: a signed distance (body space, m) with its bounds, blend and region. */
export interface SdfPrim {
  /** Signed distance at (x, y, z): < 0 inside. Need not be exact, only a fair lower bound away from the surface. */
  d(x: number, y: number, z: number): number;
  /** Axis-aligned bounds of the solid (the field is skipped well outside them). */
  lo: V3;
  hi: V3;
  /** Smooth blend radius with the shapes before it, m (0 = hard union / carve). */
  k: number;
  /** 'add' = smooth union, 'sub' = smooth carve. */
  op: 'add' | 'sub';
  /** Region tag (the attribute callback's `tag`); carves keep the tag of what they cut. */
  tag: number;
}

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/** Polynomial smooth minimum (iq), blend radius k. */
export function smin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b);
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b + (a - b) * h - k * h * (1 - h);
}

/** Smooth maximum (carving: smax(d, -c, k)). */
export function smax(a: number, b: number, k: number): number {
  return -smin(-a, -b, k);
}

/** Ellipsoid (approximate distance, iq): centre c, semi-axes r. */
export function ellipsoid(c: V3, r: V3, tag: number, k = 0, op: 'add' | 'sub' = 'add'): SdfPrim {
  return {
    d(x, y, z) {
      const px = (x - c[0]) / r[0];
      const py = (y - c[1]) / r[1];
      const pz = (z - c[2]) / r[2];
      const k0 = Math.sqrt(px * px + py * py + pz * pz);
      const qx = px / r[0];
      const qy = py / r[1];
      const qz = pz / r[2];
      const k1 = Math.sqrt(qx * qx + qy * qy + qz * qz);
      return k1 < 1e-9 ? -Math.min(r[0], r[1], r[2]) : (k0 * (k0 - 1)) / k1;
    },
    lo: [c[0] - r[0], c[1] - r[1], c[2] - r[2]],
    hi: [c[0] + r[0], c[1] + r[1], c[2] + r[2]],
    k,
    op,
    tag,
  };
}

/** Round cone (a capsule whose radius runs from ra at a to rb at b; exact, iq). */
export function roundCone(a: V3, b: V3, ra: number, rb: number, tag: number, k = 0, op: 'add' | 'sub' = 'add'): SdfPrim {
  const bax = b[0] - a[0];
  const bay = b[1] - a[1];
  const baz = b[2] - a[2];
  const l2 = bax * bax + bay * bay + baz * baz;
  const rr = ra - rb;
  const a2 = l2 - rr * rr;
  const il2 = 1 / l2;
  const r = Math.max(ra, rb);
  return {
    d(x, y, z) {
      const pax = x - a[0];
      const pay = y - a[1];
      const paz = z - a[2];
      const yy = pax * bax + pay * bay + paz * baz;
      const zz = yy - l2;
      const cx = pax * l2 - bax * yy;
      const cy = pay * l2 - bay * yy;
      const cz = paz * l2 - baz * yy;
      const x2 = cx * cx + cy * cy + cz * cz;
      const y2 = yy * yy * l2;
      const z2 = zz * zz * l2;
      const kk = Math.sign(rr) * rr * rr * x2;
      if (Math.sign(zz) * a2 * z2 > kk) return (Math.sqrt(x2 + z2) * il2 - rb);
      if (Math.sign(yy) * a2 * y2 < kk) return (Math.sqrt(x2 + y2) * il2 - ra);
      return ((Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - ra);
    },
    lo: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.min(a[2], b[2]) - r],
    hi: [Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r, Math.max(a[2], b[2]) + r],
    k,
    op,
    tag,
  };
}

/** A chain of round cones through points with radii (a smooth limb, finger or toe). */
export function chain(points: readonly V3[], radii: readonly number[], tag: number, k = 0, kJoint = 0.02): SdfPrim[] {
  const out: SdfPrim[] = [];
  for (let i = 0; i + 1 < points.length; i++) out.push(roundCone(points[i], points[i + 1], radii[i], radii[i + 1], tag, i === 0 ? k : kJoint));
  return out;
}

/**
 * A loft along x: at each station x the section is a superellipse in (y, z) centred at (cy(x), 0) with half-width
 * w(x) and separate half-heights above (top) and below (bot) its centre, exponent e (2 = ellipse, larger = boxier;
 * default 2); beyond its ends it closes with a round cap. `sec(x)` returns [cy, w, top, bot] or [cy, w, top, bot, e].
 * (Sections are vertical, so it suits bodies whose axis is near horizontal.)
 */
export function loftX(x0: number, x1: number, sec: (x: number) => readonly number[], lo: V3, hi: V3, tag: number, k = 0): SdfPrim {
  return {
    d(x, y, z) {
      const xc = clamp(x, x0, x1);
      const s = sec(xc);
      const cy = s[0];
      const w = s[1];
      const e = s.length > 4 ? s[4] : 2;
      const dy = y - cy;
      const ry = dy > 0 ? s[2] : s[3];
      const px = z / w;
      const py = dy / ry;
      let d2: number;
      if (e === 2) {
        const k0 = Math.sqrt(px * px + py * py);
        const qx = px / w;
        const qy = py / ry;
        const k1 = Math.sqrt(qx * qx + qy * qy);
        d2 = k1 < 1e-9 ? -Math.min(w, ry) : (k0 * (k0 - 1)) / k1;
      } else {
        // Superellipse: the normalised radius f, scaled back to metres along the ray from the centre.
        const f = (Math.abs(px) ** e + Math.abs(py) ** e) ** (1 / e);
        const L = Math.sqrt(z * z + dy * dy);
        d2 = f < 1e-9 ? -Math.min(w, ry) : ((f - 1) * L) / f;
      }
      const dx = Math.abs(x - xc);
      if (dx === 0) return d2;
      return d2 > 0 ? Math.hypot(d2, dx) : Math.max(d2, dx);
    },
    lo,
    hi,
    k,
    op: 'add',
    tag,
  };
}

/** Distance from a point to an axis-aligned box (0 inside). */
function boxDist(x: number, y: number, z: number, lo: V3, hi: V3): number {
  const dx = Math.max(lo[0] - x, 0, x - hi[0]);
  const dy = Math.max(lo[1] - y, 0, y - hi[1]);
  const dz = Math.max(lo[2] - z, 0, z - hi[2]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** A field: the primitives combined in order, plus an optional surface displacement (skin folds, rugosity). */
export class Sculpt {
  constructor(
    readonly prims: readonly SdfPrim[],
    /** Added to the distance (negative = raised skin), small (a few cm): wrinkles, bosses. */
    readonly displace: ((x: number, y: number, z: number, tag: number) => number) | null = null,
  ) {}

  /** The field value, and the tag of the nearest additive primitive in `tagOut[0]` if given. */
  eval(x: number, y: number, z: number, tagOut?: number[]): number {
    let d = 1e9;
    let best = 1e9;
    let tag = 0;
    for (const p of this.prims) {
      // The box is a lower bound on a primitive's distance only outside it (lb > 0); inside, the primitive may be the
      // nearer surface whatever d is.
      if (p.op === 'add') {
        const lb = boxDist(x, y, z, p.lo, p.hi);
        if (lb > 0 && lb > d + p.k) continue;
        const v = p.d(x, y, z);
        if (v < best) {
          best = v;
          tag = p.tag;
        }
        d = d >= 1e8 ? v : smin(d, v, p.k);
      } else {
        const lb = boxDist(x, y, z, p.lo, p.hi);
        if (lb > 0 && lb > -d + p.k) continue;
        d = smax(d, -p.d(x, y, z), p.k);
      }
    }
    if (tagOut) tagOut[0] = tag;
    if (this.displace) d += this.displace(x, y, z, tag);
    return d;
  }

  /** Unit gradient (outward normal), tetrahedral differences of step e (four evaluations). */
  normal(x: number, y: number, z: number, e: number, out: THREE.Vector3): THREE.Vector3 {
    const a = this.eval(x + e, y - e, z - e);
    const b = this.eval(x - e, y - e, z + e);
    const c = this.eval(x - e, y + e, z - e);
    const d = this.eval(x + e, y + e, z + e);
    out.set(a - b - c + d, -a - b + c + d, -a + b - c + d);
    const l = out.length();
    return l > 1e-12 ? out.multiplyScalar(1 / l) : out.set(0, 1, 0);
  }
}

/** A meshed sculpt: positions, normals, tags and triangle indices. */
export interface SculptMesh {
  positions: Float32Array;
  normals: Float32Array;
  tags: Uint8Array;
  index: Uint32Array;
  /** Field samples taken (build cost). */
  samples: number;
}

/** Cell size along one axis as a function of position (a rectilinear grid: fine where detail is, coarse elsewhere). */
export type Spacing = number | ((v: number) => number);
export interface GridSpacing {
  x: Spacing;
  y: Spacing;
  z: Spacing;
}

function axis(lo: number, hi: number, s: Spacing): Float64Array {
  const out: number[] = [lo];
  let v = lo;
  while (v < hi) {
    v += Math.max(1e-3, typeof s === 'number' ? s : s(v));
    out.push(v);
  }
  return new Float64Array(out);
}

/**
 * Surface nets over the box [lo, hi] on a rectilinear grid (a uniform cell size h, or a cell size per axis as a
 * function of position). Normals are the field's gradient at a step of half the local cell.
 */
export function meshSculpt(field: Sculpt, lo: V3, hi: V3, spacing: number | GridSpacing): SculptMesh {
  const sp: GridSpacing = typeof spacing === 'number' ? { x: spacing, y: spacing, z: spacing } : spacing;
  const X = axis(lo[0], hi[0], sp.x);
  const Y = axis(lo[1], hi[1], sp.y);
  const Z = axis(lo[2], hi[2], sp.z);
  const nx = X.length;
  const ny = Y.length;
  const nz = Z.length;
  const B = 4;
  const bx = Math.ceil((nx - 1) / B);
  const by = Math.ceil((ny - 1) / B);
  const bz = Math.ceil((nz - 1) / B);
  let samples = 0;
  const xi = (i: number): number => X[Math.min(i, nx - 1)];
  const yj = (j: number): number => Y[Math.min(j, ny - 1)];
  const zk = (k: number): number => Z[Math.min(k, nz - 1)];

  // Coarse pass: the field at the block corners; a block can hold surface only if a corner lies within the block's
  // diagonal of it (the field is a distance bound). Cells outside such blocks are sampled only on demand.
  const cx = bx + 1;
  const cy = by + 1;
  const cz = bz + 1;
  const coarse = new Float32Array(cx * cy * cz);
  for (let k = 0; k < cz; k++)
    for (let j = 0; j < cy; j++)
      for (let i = 0; i < cx; i++) {
        coarse[(k * cy + j) * cx + i] = field.eval(xi(i * B), yj(j * B), zk(k * B));
        samples++;
      }
  const marked = new Uint8Array(bx * by * bz);
  for (let k = 0; k < bz; k++)
    for (let j = 0; j < by; j++)
      for (let i = 0; i < bx; i++) {
        const diag = Math.hypot(xi(i * B + B) - xi(i * B), yj(j * B + B) - yj(j * B), zk(k * B + B) - zk(k * B));
        let m = 1e9;
        for (let c = 0; c < 8; c++) m = Math.min(m, Math.abs(coarse[((k + ((c >> 2) & 1)) * cy + j + ((c >> 1) & 1)) * cx + i + (c & 1)]));
        if (m < diag * 1.1) marked[(k * by + j) * bx + i] = 1;
      }

  // Fine samples on demand.
  const val = new Float32Array(nx * ny * nz).fill(Number.NaN);
  const S = (i: number, j: number, k: number): number => {
    const id = (k * ny + j) * nx + i;
    let v = val[id];
    if (Number.isNaN(v)) {
      v = field.eval(X[i], Y[j], Z[k]);
      val[id] = v;
      samples++;
    }
    return v;
  };

  const vid = new Int32Array((nx - 1) * (ny - 1) * (nz - 1)).fill(-1);
  const pos: number[] = [];
  const nrm: number[] = [];
  const tags: number[] = [];
  const tmpN = new THREE.Vector3();
  const tagOut = [0];
  const corner = new Float64Array(8);
  const EDGES = [
    [0, 1], [2, 3], [4, 5], [6, 7], // x
    [0, 2], [1, 3], [4, 6], [5, 7], // y
    [0, 4], [1, 5], [2, 6], [3, 7], // z
  ];
  const vertexOf = (i: number, j: number, k: number): number => {
    const id = (k * (ny - 1) + j) * (nx - 1) + i;
    if (vid[id] >= 0) return vid[id];
    for (let c = 0; c < 8; c++) corner[c] = S(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1));
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let n = 0;
    for (const [a, b] of EDGES) {
      const va = corner[a];
      const vb = corner[b];
      if (va < 0 === vb < 0) continue;
      const t = va / (va - vb);
      sx += (a & 1) + ((b & 1) - (a & 1)) * t;
      sy += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t;
      sz += ((a >> 2) & 1) + (((b >> 2) & 1) - ((a >> 2) & 1)) * t;
      n++;
    }
    const hx = X[i + 1] - X[i];
    const hy = Y[j + 1] - Y[j];
    const hz = Z[k + 1] - Z[k];
    const h = Math.min(hx, hy, hz);
    let x = X[i] + (sx / Math.max(1, n)) * hx;
    let y = Y[j] + (sy / Math.max(1, n)) * hy;
    let z = Z[k] + (sz / Math.max(1, n)) * hz;
    // Project onto the surface (one Newton step along the gradient, limited to half a cell).
    const d0 = field.eval(x, y, z);
    field.normal(x, y, z, 0.5 * h, tmpN);
    const st = clamp(d0, -0.5 * h, 0.5 * h);
    x -= tmpN.x * st;
    y -= tmpN.y * st;
    z -= tmpN.z * st;
    field.eval(x, y, z, tagOut);
    field.normal(x, y, z, 0.5 * h, tmpN);
    const v = pos.length / 3;
    pos.push(x, y, z);
    nrm.push(tmpN.x, tmpN.y, tmpN.z);
    tags.push(tagOut[0]);
    vid[id] = v;
    return v;
  };

  const index: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    if (flip) index.push(a, b, c, a, c, d);
    else index.push(a, c, b, a, d, c);
  };
  for (let bk = 0; bk < bz; bk++)
    for (let bj = 0; bj < by; bj++)
      for (let bi = 0; bi < bx; bi++) {
        if (!marked[(bk * by + bj) * bx + bi]) continue;
        for (let k = bk * B; k < Math.min(nz, bk * B + B); k++)
          for (let j = bj * B; j < Math.min(ny, bj * B + B); j++)
            for (let i = bi * B; i < Math.min(nx, bi * B + B); i++) {
              const v0 = S(i, j, k);
              // Edge along x: the four cells around it share (j-1..j, k-1..k).
              if (i + 1 < nx && j > 0 && k > 0 && j < ny - 1 && k < nz - 1) {
                const v1 = S(i + 1, j, k);
                if (v0 < 0 !== v1 < 0) quad(vertexOf(i, j - 1, k - 1), vertexOf(i, j, k - 1), vertexOf(i, j, k), vertexOf(i, j - 1, k), v0 < 0);
              }
              if (j + 1 < ny && i > 0 && k > 0 && i < nx - 1 && k < nz - 1) {
                const v1 = S(i, j + 1, k);
                if (v0 < 0 !== v1 < 0) quad(vertexOf(i - 1, j, k - 1), vertexOf(i - 1, j, k), vertexOf(i, j, k), vertexOf(i, j, k - 1), v0 < 0);
              }
              if (k + 1 < nz && i > 0 && j > 0 && i < nx - 1 && j < ny - 1) {
                const v1 = S(i, j, k + 1);
                if (v0 < 0 !== v1 < 0) quad(vertexOf(i - 1, j - 1, k), vertexOf(i, j - 1, k), vertexOf(i, j, k), vertexOf(i - 1, j, k), v0 < 0);
              }
            }
      }
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), tags: new Uint8Array(tags), index: new Uint32Array(index), samples };
}
