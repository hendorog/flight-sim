// Paint and metalwork of the lifting surfaces and wheel fairings of a type whose livery has `surfaces` (LiveryDef):
// per surface one colour map (painted tips, seams, gap shadows, light wear) and one detail map (R = bump height, 128
// flush; G = roughness) in the texture coordinates of liftingSurface.ts: u = metres of span, v = 0..0.5 along the
// lower surface from the trailing to the leading edge, 0.5..1 along the upper surface back to the trailing edge.
// Left and right share the coordinates, so nothing here may be handed (no lettering).
//
// Layout taken from photographs of the 172S: pressed stiffening beads across the flaps, ailerons and elevators about
// 0.11 m apart, protruding rivets along ribs, stringers and the spar, flush skin forward of the front spar. Rib stations
// are approximate; depths, darkening and wear are set by eye.

import * as THREE from 'three';
import type { LiveryDef, TailVisualDef, WingVisualDef, FRD } from './airframe/types';

type RGB = FRD;
type Ctx = CanvasRenderingContext2D;
type Surfaces = NonNullable<LiveryDef['surfaces']>;

export interface SurfaceMaps { colour: THREE.CanvasTexture; detail: THREE.CanvasTexture }

/** A moving surface in the skin: span y0..y1, aft of chord fraction `hinge`. */
interface Moving { y0: number; y1: number; hinge: number }

interface Layout {
  /** Half span: the maps' range of u, m. */
  span: number;
  /** A mean chord, for lengths along it, m. */
  chord: number;
  ribs: readonly number[];
  /** Chord fractions of the rivet rows along the span, and of the skin laps. */
  rows: readonly number[];
  laps: readonly number[];
  moving: readonly Moving[];
  /** The band-coloured tip starts here, m of span. */
  tipFrom: number;
  tank?: Surfaces['tank'];
  capWear?: readonly { y: number; xc: number }[];
}

const css = (c: RGB, a = 1): string => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
const dark = (a: number): string => `rgba(24,26,30,${a})`;

function canvas(w: number, h: number): Ctx {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d')!;
}

function texture(g: Ctx, colour: boolean, range: number): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(g.canvas);
  t.flipY = false;
  t.colorSpace = colour ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 8;
  t.repeat.set(1 / range, 1);
  return t;
}

/** Repeatable pseudo-random numbers in [0, 1). */
function random(seed: number): () => number {
  let h = seed >>> 0;
  return () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
}

const BEAD_PITCH = 0.112;
const BEAD_WIDTH = 0.026;
/** Beads start this far (chord fraction) behind the hinge and end short of the trailing edge. */
const beadStart = (m: Moving): number => m.hinge + 0.055;
const BEAD_END = 0.975;

function draw(o: Layout, livery: LiveryDef, w: number, hColour: number, hDetail: number): SurfaceMaps {
  const { base, band, accent } = livery.palette;
  const px = w / o.span;
  /** Row of chord fraction xc on the upper (1) or lower (-1) surface. */
  const row = (xc: number, s: 1 | -1, H: number): number => (0.5 + s * 0.5 * xc) * H;
  const rect = (g: Ctx, H: number, y0: number, y1: number, xa: number, xb: number, s: 1 | -1): void => {
    const a = row(xa, s, H);
    const b = row(xb, s, H);
    g.fillRect(y0 * px, Math.min(a, b), (y1 - y0) * px, Math.abs(b - a));
  };
  const SIDES = [1, -1] as const;

  // --- colour ---
  const c = canvas(w, hColour);
  const HC = hColour;
  c.fillStyle = css(base);
  c.fillRect(0, 0, w, HC);
  // Broad, faint unevenness: sun-chalked and washed areas.
  const rnd = random(0x5172);
  for (let i = 0; i < 70; i++) {
    const x = rnd() * w;
    const y = rnd() * HC;
    const r = (0.15 + 0.4 * rnd()) * px;
    const grad = c.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(120,118,105,${0.035 * rnd()})`);
    grad.addColorStop(1, 'rgba(120,118,105,0)');
    c.fillStyle = grad;
    c.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  for (const s of SIDES) {
    c.fillStyle = dark(0.1);
    for (const y of o.ribs) rect(c, HC, y - 0.003, y + 0.003, 0.1, Math.min(0.7, ...o.moving.map((m) => m.hinge)), s);
    c.fillStyle = dark(0.09);
    for (const xc of o.rows) rect(c, HC, 0, o.span, xc - 0.0018, xc + 0.0018, s);
    c.fillStyle = dark(0.24);
    for (const xc of o.laps) rect(c, HC, 0, o.span, xc - 0.0015, xc + 0.0015, s);
    for (const m of o.moving) {
      // Beads: a shaded flank either side of the crown.
      for (let y = m.y0 + 0.05; y < m.y1 - 0.03; y += BEAD_PITCH) {
        c.fillStyle = dark(0.13);
        rect(c, HC, y - BEAD_WIDTH / 2, y - BEAD_WIDTH / 2 + 0.006, beadStart(m), BEAD_END, s);
        rect(c, HC, y + BEAD_WIDTH / 2 - 0.006, y + BEAD_WIDTH / 2, beadStart(m), BEAD_END, s);
      }
      // Occlusion in the gap at the surface's nose and at its ends.
      const n = 6;
      for (let k = 0; k < n; k++) {
        c.fillStyle = dark(0.42 * (1 - k / n));
        rect(c, HC, m.y0, m.y1, m.hinge + 0.018 + k * 0.004, m.hinge + 0.022 + k * 0.004, s);
      }
      c.fillStyle = dark(0.5);
      rect(c, HC, m.y0 - 0.006, m.y0 + 0.012, m.hinge, 1, s);
      rect(c, HC, m.y1 - 0.012, m.y1 + 0.006, m.hinge, 1, s);
    }
  }
  if (o.tank) {
    // The integral tank's cover plate and its sealant line on the upper skin.
    c.strokeStyle = dark(0.2);
    c.lineWidth = 1.6;
    const t = o.tank;
    c.strokeRect(t.y0 * px, row(t.xc0, 1, HC), (t.y1 - t.y0) * px, row(t.xc1, 1, HC) - row(t.xc0, 1, HC));
  }
  for (const cap of o.capWear ?? []) {
    // Spilt fuel dries to a faint stain running aft of the filler.
    const y0 = row(cap.xc, 1, HC);
    const y1 = row(Math.min(0.69, cap.xc + 0.33), 1, HC);
    const grad = c.createLinearGradient(0, y0, 0, y1);
    grad.addColorStop(0, 'rgba(116,122,116,0.26)');
    grad.addColorStop(1, 'rgba(116,122,116,0)');
    c.fillStyle = grad;
    c.beginPath();
    c.moveTo((cap.y - 0.03) * px, y0);
    c.lineTo((cap.y + 0.03) * px, y0);
    c.lineTo((cap.y + 0.075) * px, y1);
    c.lineTo((cap.y - 0.05) * px, y1);
    c.fill();
  }
  // Insects and dust along the leading edge.
  for (let i = 0; i < 420; i++) {
    const xc = 0.035 * rnd() ** 2;
    const s = rnd() < 0.5 ? 1 : -1;
    c.fillStyle = `rgba(70,62,48,${0.12 + 0.3 * rnd()})`;
    c.beginPath();
    c.arc(rnd() * w, row(xc, s, HC), 0.5 + 0.7 * rnd(), 0, Math.PI * 2);
    c.fill();
  }
  // Painted tip over everything, with the accent line inboard of it and base colour between.
  c.fillStyle = css(band, 0.97);
  c.fillRect(o.tipFrom * px, 0, w, HC);
  c.fillStyle = css(accent, 0.97);
  c.fillRect((o.tipFrom - 0.055) * px, 0, 0.026 * px, HC);
  c.fillStyle = dark(0.35);
  c.fillRect((o.tipFrom - 0.002) * px, 0, 0.004 * px, HC);

  // --- detail ---
  const d = canvas(w, hDetail);
  const HD = hDetail;
  const flush = 'rgb(128,72,0)';
  d.fillStyle = flush;
  d.fillRect(0, 0, w, HD);
  const perChord = HD / 2 / o.chord;
  const rivet = (y: number, xc: number, s: 1 | -1): void => {
    d.beginPath();
    d.ellipse(y * px, row(xc, s, HD), Math.max(1.1, 0.0034 * px), Math.max(1.1, 0.0034 * perChord), 0, 0, Math.PI * 2);
    d.fill();
  };
  for (const s of SIDES) {
    d.fillStyle = 'rgb(100,120,0)';
    for (const xc of o.laps) rect(d, HD, 0, o.span, xc - 0.001, xc + 0.001, s);
    d.fillStyle = 'rgb(168,92,0)';
    const aft = Math.min(0.7, ...o.moving.map((m) => m.hinge)) - 0.01;
    for (const y of o.ribs) for (let xc = 0.12; xc < aft; xc += 0.032 / o.chord) rivet(y, xc, s);
    for (const xc of o.rows) for (let y = 0.02; y < o.tipFrom; y += 0.032) rivet(y, xc, s);
    for (const m of o.moving) {
      for (let y = m.y0 + 0.05; y < m.y1 - 0.03; y += BEAD_PITCH) {
        // The crown in four steps; its ends run out over a few centimetres.
        for (let k = 1; k <= 4; k++) {
          const half = (BEAD_WIDTH / 2) * Math.cos((k / 5) * (Math.PI / 2));
          const v = Math.round(128 + 70 * Math.sin((k / 4) * (Math.PI / 2)));
          d.fillStyle = `rgb(${v},78,0)`;
          rect(d, HD, y - half, y + half, beadStart(m) + 0.006 * k, BEAD_END - 0.004 * k, s);
        }
        d.fillStyle = 'rgb(168,92,0)';
        rivet(y + BEAD_PITCH / 2, m.hinge + 0.045, s);
      }
    }
  }
  if (o.tank) {
    const t = o.tank;
    d.fillStyle = 'rgb(168,92,0)';
    for (let y = t.y0; y <= t.y1; y += 0.03) for (const xc of [t.xc0, t.xc1]) rivet(y, xc, 1);
  }
  return { colour: texture(c, true, o.span), detail: texture(d, false, o.span) };
}

/** Maps of the wing with its flaps and ailerons. */
export function wingMaps(livery: LiveryDef, wing: WingVisualDef): SurfaceMaps {
  const s = livery.surfaces!;
  const span = wing.breaks[wing.breaks.length - 1].y;
  return draw(
    {
      span,
      chord: wing.breaks[0].chord,
      ribs: s.wingRibs,
      rows: [0.13, 0.235, 0.31, 0.44, 0.57, 0.665],
      laps: [0.225, 0.675],
      moving: wing.bays.filter((b) => b.kind !== 'fixed').map((b) => ({ y0: b.from, y1: b.to, hinge: 1 - (b.chordFraction ?? 0.25) })),
      tipFrom: span - s.wingTip,
      tank: s.tank,
      capWear: wing.fuelCaps,
    },
    livery, 2048, 1024, 2048,
  );
}

/** Maps of the tailplane with its elevators and tabs. */
export function tailMaps(livery: LiveryDef, tail: TailVisualDef): SurfaceMaps {
  const s = livery.surfaces!;
  const span = tail.h.span / 2;
  return draw(
    {
      span,
      chord: tail.h.rootChord,
      ribs: s.tailRibs,
      rows: [0.16, 0.52],
      laps: [0.3],
      moving: [{ y0: tail.h.innerCutY, y1: span - 0.012, hinge: 1 - tail.h.chordFraction }],
      tipFrom: span - s.tailTip,
    },
    livery, 1024, 1024, 1024,
  );
}

/** Wheel fairing colour in side projection: u nose to tail, v top to bottom (gear.ts pantGeometry). */
export function fairingMap(livery: LiveryDef): THREE.CanvasTexture {
  const { base, band, accent } = livery.palette;
  const W = 512;
  const H = 256;
  const g = canvas(W, H);
  g.fillStyle = css(base);
  g.fillRect(0, 0, W, H);
  // The fuselage's band and accent again, sweeping up to the tail.
  const sweep = (y0: number, y1: number, thick: number, colour: string): void => {
    g.fillStyle = colour;
    g.beginPath();
    g.moveTo(0, y0);
    g.quadraticCurveTo(W * 0.5, y0, W, y1);
    g.lineTo(W, y1 + thick * 0.45);
    g.quadraticCurveTo(W * 0.5, y0 + thick, 0, y0 + thick);
    g.fill();
  };
  sweep(140, 96, 46, css(band));
  sweep(122, 82, 9, css(accent));
  // Road dirt and scuffs low down and behind the wheel.
  const grad = g.createLinearGradient(0, H * 0.66, 0, H);
  grad.addColorStop(0, 'rgba(92,80,62,0)');
  grad.addColorStop(1, 'rgba(92,80,62,0.5)');
  g.fillStyle = grad;
  g.fillRect(0, 0, W, H);
  const rnd = random(0x900d);
  for (let i = 0; i < 110; i++) {
    g.fillStyle = `rgba(66,58,46,${0.1 + 0.25 * rnd()})`;
    g.fillRect(W * (0.25 + 0.7 * rnd()), H * (0.72 + 0.27 * rnd()), 2 + 9 * rnd() ** 2, 1);
  }
  return texture(g, true, 1);
}
