// A seeded world built from a handed-over model (heightfield.ts SeededModel: the macro cells, the slopes, the streams'
// raster and the build's cached stages) is the world built from scratch, bit for bit: every channel array, the falls,
// the lakes and the ground at thousands of points. Built three times per case: fresh, from the fresh build's model,
// and from that build's model again (what a browser's cache and the terrain workers get).
import { afterAll, describe, expect, it } from 'vitest';
import { airfields } from '../../src/world/airfields';
import { setEra } from '../../src/world/era/eraState';
import { hydrology, makeSample, provideSeededModel, sampleTerrain, seededModel, type SeededModel } from '../../src/world/terrain/heightfield';
import { setStageCapture, stageStats } from '../../src/world/terrain/buildStages';
import { setWorldSeed } from '../../src/world/worldSeed';

/** FNV-1a over the bytes of numbers (as float64) and strings. */
class Hash {
  private h = 0x811c9dc5;
  private readonly f = new Float64Array(1);
  private readonly b = new Uint8Array(this.f.buffer);
  num(v: number): void {
    this.f[0] = v;
    for (let i = 0; i < 8; i++) this.h = Math.imul(this.h ^ this.b[i], 0x01000193);
  }
  arr(a: ArrayLike<number>): void {
    this.num(a.length);
    for (let i = 0; i < a.length; i++) this.num(a[i]);
  }
  str(s: string): void {
    for (let i = 0; i < s.length; i++) this.h = Math.imul(this.h ^ s.charCodeAt(i), 0x01000193);
  }
  get value(): string {
    return (this.h >>> 0).toString(16);
  }
}

const trace: number[][] = [];
/** Everything of the world that is drawn or flown over, as a few hashes (one per part, so a difference says where). */
function fingerprint(): Record<string, string> {
  const out: Record<string, string> = {};
  const part = (name: string, fill: (h: Hash) => void): void => {
    const h = new Hash();
    fill(h);
    out[name] = h.value;
  };
  const rivers = hydrology.rivers ?? [];
  part('lines', (h) => {
    h.num(rivers.length);
    for (const r of rivers) {
      for (const [k, v] of Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1))) {
        h.str(k);
        if (ArrayBuffer.isView(v)) h.arr(v as unknown as ArrayLike<number>);
        else if (typeof v === 'number') h.num(v);
        else h.str(JSON.stringify(v, (_k, x) => (ArrayBuffer.isView(x) ? Array.from(x as unknown as ArrayLike<number>) : x)) ?? '');
      }
    }
  });
  part('falls', (h) => h.str(JSON.stringify(hydrology.falls ?? [])));
  part('lakes', (h) => h.str(JSON.stringify(hydrology.lakes)));
  part('fields', (h) => h.str(JSON.stringify(airfields())));
  const s = makeSample();
  const ground = (h: Hash, n: number, e: number): void => {
    sampleTerrain(n, e, s);
    h.num(s.ground);
    h.num(s.standing);
    h.num(s.river);
    h.num(s.riverDist);
    h.num(hydrology.lakeMask ? hydrology.lakeMask.at(n, e) : 0);
  };
  // The ground: on and beside the channels (every 9th sample of every line, and 3 widths either side) ...
  part('groundByChannels', (h) => {
    trace.push([]);
    for (const r of rivers) {
      for (let i = 0; i + 1 < r.north.length; i += 9) {
        const dn = r.north[i + 1] - r.north[i], de = r.east[i + 1] - r.east[i];
        const len = Math.hypot(dn, de) || 1;
        for (const k of [0, -3, 3]) ground(h, r.north[i] - (de / len) * k * (r.halfWidth[i] + 2), r.east[i] + (dn / len) * k * (r.halfWidth[i] + 2));
        for (const k of [0, -3, 3]) { sampleTerrain(r.north[i] - (de / len) * k * (r.halfWidth[i] + 2), r.east[i] + (dn / len) * k * (r.halfWidth[i] + 2), s); trace[trace.length - 1].push(rivers.indexOf(r), i, k, s.ground, s.standing, s.river, s.riverDist); }
      }
    }
  });
  // ... about the airfields ...
  part('groundByFields', (h) => {
    for (const f of airfields()) for (let a = -1500; a <= 1500; a += 150) for (let b = -600; b <= 600; b += 150) ground(h, f.north + a, f.east + b);
  });
  // ... and over the whole domain.
  part('groundGrid', (h) => {
    for (let n = -60000; n <= 60000; n += 2500) for (let e = -60000; e <= 60000; e += 2500) ground(h, n, e);
  });
  return out;
}

/** A model as another thread or the cache hands it over: a structured clone. */
const handed = (m: SeededModel | null): SeededModel => structuredClone(m!);

function builds(seed: number, taken: string[][]): Record<string, string>[] {
  setStageCapture(true);
  const ms: number[] = [];
  const build = (): void => {
    const t0 = performance.now();
    setWorldSeed(seed);
    ms.push(Math.round(performance.now() - t0));
  };
  setWorldSeed(0);
  provideSeededModel(null);
  build();
  taken.push([...stageStats.taken]);
  const fresh = fingerprint();
  const m1 = handed(seededModel());
  setWorldSeed(0);
  provideSeededModel(m1);
  build();
  taken.push([...stageStats.taken]);
  const second = fingerprint();
  const m2 = handed(seededModel());
  setWorldSeed(0);
  provideSeededModel(m2);
  build();
  taken.push([...stageStats.taken]);
  const third = fingerprint();
  // And as a worker or a load from the cache builds: taking the payload itself, keeping nothing to hand on.
  setStageCapture(false);
  setWorldSeed(0);
  provideSeededModel(handed(m2));
  build();
  taken.push([...stageStats.taken]);
  const inPlace = fingerprint();
  if (seededModel()?.stages) throw new Error('a build that keeps no stages handed some on');
  setStageCapture(true);
  provideSeededModel(null);
  (globalThis as unknown as { process?: { stdout: { write(s: string): void } } }).process?.stdout.write(`\nSTAGECACHE seed ${seed}: builds ${ms.join(' / ')} ms; taken ${taken[1].join(', ')}\n`);
  return [fresh, second, third, inPlace];
}

afterAll(() => {
  setStageCapture(false);
  provideSeededModel(null);
  setEra('present');
  setWorldSeed(0);
});

describe('stages are never taken across world settings', () => {
  it('a present-day model handed to a Cretaceous build of the same seed changes nothing of it', { timeout: 900_000 }, () => {
    setStageCapture(true);
    setEra('present');
    setWorldSeed(0);
    provideSeededModel(null);
    setWorldSeed(42);
    const present = handed(seededModel());
    expect(Object.keys(present.stages ?? {}).length).toBeGreaterThan(0);
    setWorldSeed(0);
    setEra('cretaceous');
    setWorldSeed(42);
    const fresh = fingerprint();
    setWorldSeed(0);
    provideSeededModel(present);
    setWorldSeed(42);
    expect(stageStats.taken).toEqual([]);
    expect(fingerprint()).toEqual(fresh);
    provideSeededModel(null);
  });
});

describe('a seeded world from a handed-over model is the world built from scratch', () => {
  const only = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.STAGE_SEEDS;
  const cases: [number, 'present' | 'cretaceous'][] = only ? only.split(',').map((v): [number, 'present'] => [Number(v), 'present']) : [[42, 'present'], [7, 'present'], [42, 'cretaceous']];
  for (const [seed, eraId] of cases) {
    it(`seed ${seed}, ${eraId}`, { timeout: 900_000 }, () => {
      setEra(eraId);
      const taken: string[][] = [];
      const [fresh, second, third, inPlace] = builds(seed, taken);
      const differs = (a: Record<string, string>): string[] => Object.keys(fresh).filter((k) => a[k] !== fresh[k]);
      (globalThis as unknown as { process?: { stdout: { write(s: string): void } } }).process?.stdout.write(`\nSTAGEDIFF second [${differs(second)}] third [${differs(third)}]\n`);
      {
        const [A, B] = [trace[trace.length - 3], trace[trace.length - 2]];
        let shown = 0, total = 0;
        const kinds: Record<string, number> = {};
        for (let q = 0; q < A.length; q += 7) {
          const d = [3, 4, 5, 6].filter((f) => !Object.is(A[q + f], B[q + f]));
          if (!d.length) continue;
          total++;
          for (const f of d) kinds[['ground', 'standing', 'river', 'riverDist'][f - 3]] = (kinds[['ground', 'standing', 'river', 'riverDist'][f - 3]] ?? 0) + 1;
          if (shown++ < 8) (globalThis as unknown as { process?: { stdout: { write(s: string): void } } }).process?.stdout.write(`\nSTAGEPT line ${A[q]} i ${A[q + 1]} k ${A[q + 2]}: ${A.slice(q + 3, q + 7)} vs ${B.slice(q + 3, q + 7)}`);
        }
        (globalThis as unknown as { process?: { stdout: { write(s: string): void } } }).process?.stdout.write(`\nSTAGEPTS ${total} of ${A.length / 7} points differ: ${JSON.stringify(kinds)}\n`);
      }
      expect(Object.keys(fresh).length).toBeGreaterThan(5);
      expect(second).toEqual(fresh);
      expect(third).toEqual(fresh);
      expect(inPlace).toEqual(fresh);
      expect(taken[3]).toEqual(taken[1]);
      // The builds from a model took its stages; the fresh one worked them out.
      expect(taken[0]).toEqual([]);
      expect(taken[1].length).toBeGreaterThan(0);
      expect(taken[2]).toEqual(taken[1]);
    });
  }
});
