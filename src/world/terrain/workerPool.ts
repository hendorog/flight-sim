// A fixed pool of tile workers. Callers decide priorities and only submit as many jobs as `freeSlots`
// allows, so the most important work (nearest, in view) always goes first.

import type { WorkerJob, WorkerNote, WorkerResult, WorkerSetup } from './terrainWorker';

interface Pending {
  resolve: (r: WorkerResult) => void;
  reject: (e: unknown) => void;
}

export class WorkerPool {
  private readonly workers: Worker[] = [];
  private readonly load: number[] = [];
  private readonly pending = new Map<number, Pending & { worker: number; kind: string }>();
  /** Jobs done so far by kind: how many and the workers' own time on them, ms (boot measurements). */
  readonly jobStats: Record<string, { count: number; ms: number; maxMs: number }> = {};
  private lastSetup: WorkerSetup | null = null;
  private disposed = false;
  private nextId = 1;
  /** Jobs each worker may hold at once (one running, one queued keeps them busy between messages). */
  private depth = 2;

  /** How many jobs each worker may hold: 2 in flight (the nearest work first, frame by frame); more while the world
   * loads and the main thread is busy for seconds at a time (TerrainSystem.init: everything wanted is built anyway). */
  setDepth(depth: number): void {
    this.depth = Math.max(1, Math.round(depth));
  }
  /** Workers that have begun the last setup broadcast ('setupStart'), and who waits for all of them (whenStarted). */
  private started = 0;
  private startWaiters: (() => void)[] = [];
  /** How long each worker's longest setup took, ms (a seeded world's build; boot measurements). */
  readonly setupMs: number[] = [];

  constructor(size: number) {
    for (let i = 0; i < size; i++) {
      this.load.push(0);
      this.workers.push(this.spawnWorker(i));
    }
  }

  private spawnWorker(index: number): Worker {
    const w = new Worker(new URL('./terrainWorker.ts', import.meta.url), { type: 'module', name: `terrain-${index}` });
    w.onmessage = (e: MessageEvent<{ id: number; result?: WorkerResult; error?: string; ms?: number } | WorkerNote>) => {
      if ('kind' in e.data) {
        if (e.data.kind === 'setupDone') this.setupMs[index] = Math.max(this.setupMs[index] ?? 0, e.data.ms);
        else if (e.data.kind === 'setupStart' && ++this.started >= this.workers.length) for (const f of this.startWaiters.splice(0)) f();
        return;
      }
      if (e.data.error !== undefined) this.failJob(e.data.id, new Error(e.data.error));
      else {
        const kind = this.pending.get(e.data.id)?.kind;
        if (kind) {
          const st = (this.jobStats[kind] ??= { count: 0, ms: 0, maxMs: 0 });
          st.count++;
          st.ms += e.data.ms ?? 0;
          st.maxMs = Math.max(st.maxMs, e.data.ms ?? 0);
        }
        this.finish(e.data.id, e.data.result!);
      }
    };
    w.onerror = (e) => {
      e.preventDefault?.();
      this.failWorker(index, e.message || 'worker uncaught error');
    };
    w.onmessageerror = () => {
      this.failWorker(index, 'worker message deserialization error');
    };
    if (this.lastSetup) w.postMessage(this.lastSetup);
    return w;
  }

  get freeSlots(): number {
    let free = 0;
    for (const l of this.load) free += this.depth - l;
    return free;
  }

  /** Workers in the pool. */
  get size(): number {
    return this.workers.length;
  }

  get busy(): boolean {
    return this.pending.size > 0;
  }

  /**
   * Resolves once every worker has begun the setup last broadcast, or after `timeoutMs`. (A worker whose script has
   * loaded still takes its first queued messages only once this thread yields: one that has begun no longer needs it.)
   */
  whenStarted(timeoutMs: number): Promise<void> {
    if (this.started >= this.workers.length) return Promise.resolve();
    return new Promise((resolve) => {
      this.startWaiters.push(resolve);
      setTimeout(resolve, timeoutMs);
    });
  }

  /** Send shared settings to every worker; messages are ordered, so later jobs see them. */
  broadcast(setup: WorkerSetup): void {
    // A setup for the world the workers were last set up for (the full one after main.ts's early one: the same seed,
    // era and snow line) goes without the model: they have it, and copying it to each again is not free. The whole
    // setup is kept for a worker respawned later.
    const last = this.lastSetup;
    const same = !!last && last.seed === setup.seed && last.era === setup.era && (last.snowShift ?? 0) === (setup.snowShift ?? 0);
    this.lastSetup = setup;
    this.started = 0;
    const message: WorkerSetup = same ? { ...setup, model: null, sameWorld: true } : setup;
    for (const w of this.workers) w.postMessage(message);
  }

  /** Run a job on the least loaded worker, or on worker `prefer` (negative: from the last) while it has a free slot (a job that reuses what that
   * worker kept from the last one: rills.ts's raster blocks). */
  run(job: WorkerJob, prefer?: number): Promise<WorkerResult> {
    let best = 0;
    for (let i = 1; i < this.workers.length; i++) if (this.load[i] < this.load[best]) best = i;
    if (prefer !== undefined) {
      const n = this.workers.length;
      const w = ((prefer % n) + n) % n;
      if (this.load[w] < this.depth) best = w;
    }
    const id = this.nextId++;
    this.load[best]++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, worker: best, kind: job.kind });
      this.workers[best].postMessage({ id, job });
    });
  }

  private finish(id: number, result: WorkerResult): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.load[p.worker] = Math.max(0, this.load[p.worker] - 1);
    p.resolve(result);
  }

  private failJob(id: number, err: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.load[p.worker] = Math.max(0, this.load[p.worker] - 1);
    p.reject(err);
  }

  private failWorker(index: number, reason: string): void {
    if (this.disposed) return;
    console.warn(`[terrain] worker ${index} failed (${reason}); respawning`);
    try {
      this.workers[index]?.terminate();
    } catch {
      // ignore termination failure
    }
    this.load[index] = 0;
    const failed: Array<Pending & { worker: number; kind: string }> = [];
    for (const [id, p] of this.pending) {
      if (p.worker === index) {
        this.pending.delete(id);
        failed.push(p);
      }
    }
    this.workers[index] = this.spawnWorker(index);
    const err = new Error(reason);
    for (const p of failed) p.reject(err);
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.workers) w.terminate();
    for (const p of this.pending.values()) p.reject(new Error('worker pool disposed'));
    this.pending.clear();
  }
}

/** Workers of the default pool: a seeded world builds the full river/hillslope network in every tile worker (~600-900 MB
 * per worker), so its pool is capped at 4 (tab memory, and cache bandwidth across the simultaneous builds). */
export function defaultPoolSize(seeded: boolean): number {
  const threads = navigator.hardwareConcurrency || 4;
  return Math.min(seeded ? 4 : 8, Math.max(2, threads - 2));
}

let early: WorkerPool | null = null;

/**
 * Start the default pool before the Simulator exists (main.ts, a seeded world) and send it `setup`: the workers build
 * their copy of the world while the main thread builds its own, not after it. Resolves once every worker has begun (the
 * main thread's build blocks it; a worker that has not begun would wait for it). TerrainSystem takes the pool over
 * (takePrestartedPool) and sends the full setup: the same era and seed, so nothing is built twice.
 */
export function prestartPool(setup: WorkerSetup): Promise<void> {
  early?.dispose();
  early = new WorkerPool(defaultPoolSize(setup.seed !== 0));
  early.broadcast(setup);
  return early.whenStarted(8000);
}

/** The prestarted pool if it has `size` workers (handed over once), else null (a mismatched one is disposed of). */
export function takePrestartedPool(size: number): WorkerPool | null {
  const p = early;
  early = null;
  if (p && p.size !== size) {
    p.dispose();
    return null;
  }
  return p;
}
