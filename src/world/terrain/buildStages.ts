// A seeded world's build keeps the outputs of its most expensive stages (riverNetwork.ts) with the model it hands on
// (heightfield.ts SeededModel.stages): the browser's cache and the terrain workers then take those outputs instead of
// working them out again. A stage is a block of the build whose whole effect is a set of plain arrays and numbers
// written after it; `check` is a hash of everything the block reads of the build so far, so an output is only ever
// used for the very inputs it was worked out from (a stale entry - the code before the stage changed - is a miss, and
// the stage runs). What a stage's own code computes is covered by the cache's code hash (macroCache.ts).
//
// The build writes on what it takes (the airfields' holdUnder moves the lines' levels after the network is built), so
// a taken output is a copy, and an output is copied when kept: the stored payloads stay as the stage left them.
// tests/terrain/stageCache.test.ts builds worlds with and without them and compares every channel array and the ground.

export type StagePayloads = Record<string, { check: string; data: unknown }>;

/** Whether a build keeps the stages it works out. Off unless asked for: the copies are hundreds of MB and seconds of
 * work, wanted only where the model is stored for later loads (main.ts, with the cache's code hash known) - not in a
 * worker (its model goes nowhere), not in the tests' builds. */
let captureOn = false;
export function setStageCapture(on: boolean): void {
  captureOn = on;
}
let provided: StagePayloads | null = null;
let captured: StagePayloads | null = null;
/** The stages the last build took from a handed-over model, and those it worked out (boot measurements, tests). */
export const stageStats: { taken: string[]; built: string[] } = { taken: [], built: [] };

/** What every stage's check of this build begins with: the world's own settings (beginStages). */
let world = '';

/** Before a build: the payloads handed over for it (null: none), a fresh set to keep its own in, and the world's
 * settings (seed, era, snow line, the model's input key): no stage is taken across any of them. */
export function beginStages(p: StagePayloads | null, settings: string): void {
  provided = p;
  captured = {};
  world = settings;
  stageStats.taken = [];
  stageStats.built = [];
}

/** After a build: the payloads to hand on (those taken, as they were handed over, and those worked out), where the
 * build keeps them (setStageCapture); null otherwise - what it took it wrote on, and is not handed on. */
export function endStages(): StagePayloads | null {
  const c = captured;
  provided = null;
  captured = null;
  return captureOn && c && Object.keys(c).length > 0 ? c : null;
}

/**
 * A stage's handed-over output for exactly these inputs and settings; null: work it out. Where the build keeps its
 * stages the output is a copy and the payload is handed on as it came; elsewhere (a worker, a load from the cache) the
 * build takes the payload itself and writes on it, and it is forgotten here: no second copy of hundreds of MB.
 */
export function takeStage<T>(name: string, check: string): T | null {
  const p = provided?.[name];
  if (!p || p.check !== `${world}|${check}`) return null;
  stageStats.taken.push(name);
  if (captureOn) {
    if (captured) captured[name] = p;
    return structuredClone(p.data) as T;
  }
  delete provided![name];
  return p.data as T;
}

/** Keep a stage's output as it stands now (copied: the build goes on writing on its arrays), where that was asked for
 * (setStageCapture). */
export function keepStage(name: string, check: string, data: unknown): void {
  stageStats.built.push(name);
  if (captured && captureOn) captured[name] = { check: `${world}|${check}`, data: structuredClone(data) };
}

/** A hash of a stage's inputs: numbers by their float64 bytes, arrays with their lengths, strings (FNV-1a, two lanes). */
export class StageCheck {
  private a = 0x811c9dc5;
  private b = 0x9e3779b9;
  private readonly f = new Float64Array(1);
  private readonly u = new Uint32Array(this.f.buffer);
  num(v: number): this {
    this.f[0] = v;
    this.a = Math.imul(this.a ^ this.u[0], 0x01000193);
    this.a = Math.imul(this.a ^ this.u[1], 0x01000193);
    this.b = Math.imul(this.b ^ this.u[1], 0x85ebca6b) ^ (this.b >>> 13);
    this.b = Math.imul(this.b ^ this.u[0], 0xc2b2ae35) ^ (this.b >>> 16);
    return this;
  }
  arr(v: ArrayLike<number> | null | undefined): this {
    if (!v) return this.num(-1);
    this.num(v.length);
    for (let i = 0; i < v.length; i++) this.num(v[i]);
    return this;
  }
  str(s: string): this {
    this.num(s.length);
    for (let i = 0; i < s.length; i++) this.num(s.charCodeAt(i));
    return this;
  }
  get value(): string {
    return `${(this.a >>> 0).toString(16)}-${(this.b >>> 0).toString(16)}`;
  }
}
