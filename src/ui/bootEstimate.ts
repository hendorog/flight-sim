// How long a load will take, from how long the same kind of load took on this machine before. Node-safe
// (tests/ui/bootEstimate.test.ts).
//
// A load is a fixed sequence of phases (BOOT_ORDER); each lasts until the next begins. What sets the durations is the
// kind of world (BootKind): the default valley, or a seeded world whose build stages are stored (warm), whose model
// only is stored, or neither (cold). The durations of each phase are kept per bucket (era and kind) in localStorage
// and blended with each load; a bucket not yet seen starts from figures measured on the development machine, scaled
// by how this machine compared on the buckets it has seen.
//
// BootClock turns the expected durations and the phases begun so far into the fraction done and the time left. The
// loading screen (overlays.ts) animates between the clock's values on the compositor, since the page's main thread
// is blocked for most of a seeded world's build and can neither move a bar nor change a text meanwhile.

export type BootKind = 'default' | 'seed-warm' | 'seed-model' | 'seed-cold';

/** The phases of a load in order: main.ts's three, then the Simulator's boot labels. */
export const BOOT_ORDER: readonly string[] = [
  'Loading',
  'Surveying the land',
  'Shaping the land',
  'Starting the renderer',
  'Building the flight model',
  'Sky and atmosphere',
  'Aircraft',
  'Airport and valley',
  'Terrain (streaming tiles around the start position)',
  'Wildlife',
  'Controls, instruments and sound',
  'Post-processing and clouds',
  'Compiling shaders',
];

/** Phase durations of each kind on the development machine (2026-12, dev server), ms. */
const tail = { 'Starting the renderer': 50, 'Building the flight model': 240, 'Sky and atmosphere': 150, Aircraft: 280, 'Airport and valley': 1150, 'Controls, instruments and sound': 40, 'Post-processing and clouds': 90 };
export const BOOT_DEFAULTS: Readonly<Record<BootKind, Readonly<Record<string, number>>>> = {
  default: { Loading: 800, ...tail, 'Terrain (streaming tiles around the start position)': 4400, 'Compiling shaders': 1000 },
  'seed-warm': { Loading: 500, 'Surveying the land': 600, 'Shaping the land': 8200, ...tail, 'Terrain (streaming tiles around the start position)': 6600, 'Compiling shaders': 450 },
  'seed-model': { Loading: 500, 'Surveying the land': 500, 'Shaping the land': 24500, ...tail, 'Terrain (streaming tiles around the start position)': 9000, 'Compiling shaders': 450 },
  'seed-cold': { Loading: 800, 'Surveying the land': 8000, 'Shaping the land': 24500, ...tail, 'Terrain (streaming tiles around the start position)': 9000, 'Compiling shaders': 1000 },
};

export const BOOT_HISTORY_KEY = 'fs.bootTimes';
/** Worlds remembered as having their stages stored (macroCache.ts keeps three). */
const WARM_KEPT = 3;

export interface BootHistory {
  v: 1;
  /** Phase durations by bucket (bootBucket), ms. */
  buckets: Record<string, Record<string, number>>;
  /** Worlds (`seed:era:code`) whose last load found or stored the build stages, newest first. */
  warm: string[];
}

export const bootBucket = (eraId: string, kind: BootKind): string => `${eraId}|${kind}`;
const kindOf = (bucket: string): BootKind => bucket.slice(bucket.indexOf('|') + 1) as BootKind;

const sum = (r: Readonly<Record<string, number>>): number => Object.values(r).reduce((a, b) => a + b, 0);

export function parseBootHistory(text: string | null): BootHistory {
  const empty: BootHistory = { v: 1, buckets: {}, warm: [] };
  if (!text) return empty;
  try {
    const h = JSON.parse(text) as Partial<BootHistory> | null;
    if (!h || h.v !== 1 || typeof h.buckets !== 'object' || h.buckets === null) return empty;
    const buckets: BootHistory['buckets'] = {};
    for (const [key, phases] of Object.entries(h.buckets)) {
      if (!(kindOf(key) in BOOT_DEFAULTS) || typeof phases !== 'object' || phases === null) continue;
      const clean: Record<string, number> = {};
      for (const [label, ms] of Object.entries(phases)) if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) clean[label] = ms;
      buckets[key] = clean;
    }
    return { v: 1, buckets, warm: Array.isArray(h.warm) ? h.warm.filter((w): w is string => typeof w === 'string').slice(0, WARM_KEPT) : [] };
  } catch {
    return empty;
  }
}

/** The durations to expect of a load in `bucket`: its history, or the development machine's scaled to this one. */
export function expectedPhases(h: BootHistory, bucket: string): Record<string, number> {
  const seen = h.buckets[bucket];
  if (seen && sum(seen) > 0) return { ...seen };
  const ratios: number[] = [];
  for (const [key, phases] of Object.entries(h.buckets)) if (sum(phases) > 0) ratios.push(sum(phases) / sum(BOOT_DEFAULTS[kindOf(key)]));
  const scale = ratios.length > 0 ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 1;
  const out: Record<string, number> = {};
  for (const [label, ms] of Object.entries(BOOT_DEFAULTS[kindOf(bucket)])) out[label] = ms * scale;
  return out;
}

/** The history with one load's observed durations blended in (half and half with what was there). */
export function recordBoot(h: BootHistory, bucket: string, observed: Readonly<Record<string, number>>): BootHistory {
  const old = h.buckets[bucket];
  const next: Record<string, number> = {};
  for (const [label, ms] of Object.entries(observed)) next[label] = Math.round(old && label in old ? 0.5 * old[label] + 0.5 * ms : ms);
  return { ...h, buckets: { ...h.buckets, [bucket]: next } };
}

/** The history with `world` marked as having (or not having) its stages stored. */
export function markWarm(h: BootHistory, world: string, warm: boolean): BootHistory {
  const rest = h.warm.filter((w) => w !== world);
  return { ...h, warm: warm ? [world, ...rest].slice(0, WARM_KEPT) : rest };
}

export interface BootPlan {
  /** Fraction of the load done now. */
  fraction: number;
  /** Fraction done when the current phase ends, if it takes what is expected of it. */
  phaseEndFraction: number;
  /** Time until then, ms (0: the phase has overrun). */
  phaseMs: number;
  /** Time left in all, now and at the end of the current phase, ms. */
  remainingMs: number;
  remainingAfterMs: number;
  /** How far the current phase has run past what was expected of it, ms. */
  overrunMs: number;
}

/** Times are ms since the page's navigation start (performance.now()). */
export class BootClock {
  private expected: Record<string, number>;
  private current = BOOT_ORDER[0];
  private currentAt = 0;
  private readonly observed: Record<string, number> = {};

  constructor(expected: Readonly<Record<string, number>>) {
    this.expected = { ...expected };
  }

  /** The kind of load turned out to be another: the phases to come take these times. */
  setExpected(expected: Readonly<Record<string, number>>): void {
    this.expected = { ...expected };
  }

  get phase(): string {
    return this.current;
  }

  begin(label: string, now: number): void {
    if (label === this.current) return;
    this.observed[this.current] = (this.observed[this.current] ?? 0) + Math.max(0, now - this.currentAt);
    this.current = label;
    this.currentAt = now;
  }

  /** Expected time of the phases after the current one (a label outside BOOT_ORDER has none after it known). */
  private after(): number {
    const i = BOOT_ORDER.indexOf(this.current);
    let ms = 0;
    for (let j = i + 1; i >= 0 && j < BOOT_ORDER.length; j++) ms += this.expected[BOOT_ORDER[j]] ?? 0;
    return ms;
  }

  plan(now: number): BootPlan {
    const elapsed = Math.max(0, now - this.currentAt);
    const want = this.expected[this.current] ?? 0;
    const phaseMs = Math.max(0, want - elapsed);
    const after = this.after();
    const at = (t: number, left: number): number => (t + left > 0 ? t / (t + left) : 0);
    return {
      fraction: at(now, phaseMs + after),
      phaseEndFraction: at(now + phaseMs, after),
      phaseMs,
      remainingMs: phaseMs + after,
      remainingAfterMs: after,
      overrunMs: Math.max(0, elapsed - want),
    };
  }

  /** The load is over: how long each phase took. */
  finish(now: number): Record<string, number> {
    this.begin('', now);
    const out: Record<string, number> = {};
    for (const label of BOOT_ORDER) if (label in this.observed) out[label] = this.observed[label];
    return out;
  }
}

/** The countdown's text for `s` whole seconds left. */
export function remainingText(s: number): string {
  if (s >= 90) return `About ${Math.round(s / 60)} minutes left`;
  if (s > 10) return `About ${Math.ceil(s / 5) * 5} seconds left`;
  if (s >= 3) return `About ${s} seconds left`;
  return 'Almost ready';
}
