// A seeded world's macro model cells (erosion.ts steadyLattice) and its mountains' threshold hillslopes (hillslopes.ts)
// for the main thread, before the Simulator builds the
// world (main.ts): read from this browser's cache (IndexedDB, keyed by the seed and erosion.ts MODEL_VERSION), or
// worked out once in one worker (macroWorker.ts) and cached, then handed to this thread's build
// (heightfield.ts provideSeededModel); the terrain workers get them in their setup message (TerrainSystem.ts). The
// build checks the cells' input key (the noise ground and uplift sampled, the settings): a stale entry is not used,
// the build works the model out itself, and rememberSeededModel stores the fresh one. Seed 0 has no model. Node (the
// tests) never comes here: each build works the model out itself, synchronously.
//
// With the cells go the outputs of the river network's expensive stages (buildStages.ts, SeededModel.stages), stored
// once this thread's build has worked them out: a later load's build, and its terrain workers', take them instead.
// They are stored under a hash of the terrain's source (`code`: vite.config.ts terrainCode) and only used under the
// same one, so no change to that code is ever drawn from an older build's stages; without a hash they are not used.

import { provideSeededModel, seededModel, type SeededModel } from './heightfield';
import { MODEL_VERSION } from './erosion';
import type { EraId } from '../era/types';
import type { ModelReply, ModelRequest } from './macroWorker';
import type { StagePayloads } from './buildStages';

/** What prepareSeededModel did, for the automation API and the boot log. */
export interface ModelPrep {
  seed: number;
  source: 'none' | 'cache' | 'worker' | 'failed';
  ms: number;
}
export let modelPrep: ModelPrep = { seed: 0, source: 'none', ms: 0 };

/** How many worlds keep their build stages in the cache (each some hundreds of MB). */
const STAGE_SEEDS = 3;
/** The id of the list of the entries that hold stages, newest first. */
const STAGE_LIST = 'stage-list';
const DB_NAME = 'fs-terrain-model';
const STORE = 'models';
/** The key the cache entry handed over was stored under (rememberSeededModel writes when the build's differs). */
let cachedKey: string | null = null;
let cacheOn = true;
/** The terrain source's hash for this load (null: unknown, the stages are neither used nor stored), and whether the
 * cache entry handed over had stages under it. */
let codeHash: string | null = null;
let cachedStages = false;
/** The era of this load's world (part of the entries' ids). */
let eraId: EraId = 'present';

/**
 * Get the seed's model cells (the cache, else a worker) and hand them to this thread's next build. `cache` false
 * skips reading the cache (measurements: the cold path). Never throws.
 */
export async function prepareSeededModel(seed: number, era: EraId, cache = true, code: string | null = null): Promise<ModelPrep> {
  const t0 = performance.now();
  cacheOn = cache;
  cachedKey = null;
  codeHash = code;
  eraId = era;
  cachedStages = false;
  if (seed === 0) return (modelPrep = { seed, source: 'none', ms: 0 });
  try {
    const hit = cache ? await readCached(seed) : null;
    if (hit) {
      cachedKey = hit.key;
      cachedStages = !!hit.stages;
      provideSeededModel(hit);
      return (modelPrep = { seed, source: 'cache', ms: performance.now() - t0 });
    }
    const model = await computeInWorker(seed, era);
    if (model) {
      provideSeededModel(model);
      // (Stored as a copy: this thread's build keeps the cells.)
      void writeCached(copyOf(model));
      cachedKey = model.key;
    }
    modelPrep = { seed, source: model ? 'worker' : 'failed', ms: performance.now() - t0 };
  } catch (err) {
    console.warn('[terrain] no model cells handed over; the world builds its model itself', err);
    modelPrep = { seed, source: 'failed', ms: performance.now() - t0 };
  }
  return modelPrep;
}

/** After the world is built: store its model cells if the cache had none or a stale entry for this seed. */
export function rememberSeededModel(): void {
  const m = seededModel();
  // (Also when the entry had the cells but not this code's stages, and the build has now worked them out.)
  const newStages = !!m?.stages && !!codeHash && !cachedStages;
  if (!m || !cacheOn || (m.key === cachedKey && !newStages)) return;
  cachedKey = m.key;
  cachedStages = cachedStages || newStages;
  void writeCached(copyOf(m));
  // (Stored: this thread holds the stages no longer. A worker respawned later builds its world without them.)
  m.stages = null;
}

/** A copy of the model to store (this thread's build keeps its own arrays). */
function copyOf(m: SeededModel): SeededModel {
  const s = m.slopes;
  const ln = s?.lines;
  return {
    seed: m.seed,
    key: m.key,
    lattice: m.lattice.slice(),
    slopes: s
      ? {
          h: s.h.slice(),
          w: s.w.slice(),
          chan: s.chan.slice(),
          floor: s.floor.slice(),
          lz: s.lz.slice(),
          sc: s.sc,
          ...(s.dir ? { dir: s.dir.slice() } : {}),
          ...(ln ? { lines: { start: ln.start.slice(), north: ln.north.slice(), east: ln.east.slice(), half: ln.half.slice(), cap: ln.cap.slice(), ...(ln.level ? { level: ln.level.slice() } : {}) } } : {}),
        }
      : null,
    route: m.route ? m.route.slice() : null,
    // (As the stages left them: buildStages.ts keeps copies, and storing copies them again.)
    stages: m.stages ?? null,
  };
}

function computeInWorker(seed: number, era: EraId): Promise<SeededModel | null> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./macroWorker.ts', import.meta.url), { type: 'module', name: 'terrain-model' });
    w.onmessage = (e: MessageEvent<ModelReply>) => {
      w.terminate();
      resolve(e.data.model);
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message));
    };
    const req: ModelRequest = { seed, era };
    w.postMessage(req);
  });
}

interface Entry {
  id: string;
  seed: number;
  key: string;
  lattice: ArrayBuffer;
  route?: ArrayBuffer;
  /** The network's stages (buildStages.ts) and the terrain source's hash they were worked out under. */
  stages?: StagePayloads;
  code?: string;
  /** The threshold hillslopes' fine-grid fields (hillslopes.ts SlopeField), when the seed has them. */
  slopes?: {
    h: ArrayBuffer;
    w: ArrayBuffer;
    chan: ArrayBuffer;
    floor: ArrayBuffer;
    lz: ArrayBuffer;
    sc: number;
    dir?: ArrayBuffer;
    lines?: { start: ArrayBuffer; north: ArrayBuffer; east: ArrayBuffer; half: ArrayBuffer; cap: ArrayBuffer; level?: ArrayBuffer };
  };
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** One entry a seed and era (the model's slopes and the build's stages are the era's own). */
const entryId = (seed: number): string => `${seed}:${eraId}:${MODEL_VERSION}`;

async function readCached(seed: number): Promise<SeededModel | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(entryId(seed));
      req.onsuccess = () => {
        const e = req.result as Entry | undefined;
        db.close();
        if (!e || e.seed !== seed || !(e.lattice instanceof ArrayBuffer)) return resolve(null);
        const s = e.slopes;
        const ln = s?.lines;
        const lines = ln && ln.start instanceof ArrayBuffer && ln.north instanceof ArrayBuffer && ln.east instanceof ArrayBuffer && ln.half instanceof ArrayBuffer && ln.cap instanceof ArrayBuffer ? { start: new Int32Array(ln.start), north: new Float32Array(ln.north), east: new Float32Array(ln.east), half: new Float32Array(ln.half), cap: new Uint8Array(ln.cap), ...(ln.level instanceof ArrayBuffer ? { level: new Float32Array(ln.level) } : {}) } : undefined;
        const slopes = s && s.h instanceof ArrayBuffer && s.w instanceof ArrayBuffer && s.chan instanceof ArrayBuffer && s.floor instanceof ArrayBuffer && s.lz instanceof ArrayBuffer && typeof s.sc === 'number' ? { h: new Float32Array(s.h), w: new Uint8Array(s.w), chan: new Uint8Array(s.chan), floor: new Uint8Array(s.floor), lz: new Float32Array(s.lz), sc: s.sc, ...(s.dir instanceof ArrayBuffer ? { dir: new Uint8Array(s.dir) } : {}), ...(lines ? { lines } : {}) } : null;
        const route = e.route instanceof ArrayBuffer ? new Float32Array(e.route) : null;
        const stages = e.stages && codeHash && e.code === codeHash ? e.stages : null;
        resolve({ seed, key: e.key, lattice: new Float32Array(e.lattice), slopes, route, stages });
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writeCached(m: SeededModel): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const entry: Entry = {
      id: entryId(m.seed),
      seed: m.seed,
      key: m.key,
      lattice: m.lattice.buffer as ArrayBuffer,
      ...(m.route ? { route: m.route.buffer as ArrayBuffer } : {}),
      ...(m.stages && codeHash ? { stages: m.stages, code: codeHash } : {}),
    };
    if (m.slopes) {
      const ln = m.slopes.lines;
      entry.slopes = {
        h: m.slopes.h.buffer as ArrayBuffer,
        w: m.slopes.w.buffer as ArrayBuffer,
        chan: m.slopes.chan.buffer as ArrayBuffer,
        floor: m.slopes.floor.buffer as ArrayBuffer,
        lz: m.slopes.lz.buffer as ArrayBuffer,
        sc: m.slopes.sc,
        ...(m.slopes.dir ? { dir: m.slopes.dir.buffer as ArrayBuffer } : {}),
        ...(ln ? { lines: { start: ln.start.buffer as ArrayBuffer, north: ln.north.buffer as ArrayBuffer, east: ln.east.buffer as ArrayBuffer, half: ln.half.buffer as ArrayBuffer, cap: ln.cap.buffer as ArrayBuffer, ...(ln.level ? { level: ln.level.buffer as ArrayBuffer } : {}) } } : {}),
      };
    }
    const store = tx.objectStore(STORE);
    store.put(entry);
    // (An entry from before the era was part of the id is never read again.)
    store.delete(`${m.seed}:${MODEL_VERSION}`);
    // The stages are hundreds of MB a world: only the STAGE_SEEDS worlds stored last are kept (a small list of them is
    // kept beside the entries; an older world's whole entry goes, and its next load works it out again).
    if (entry.stages) {
      const list = store.get(STAGE_LIST);
      list.onsuccess = () => {
        const ids = [entry.id, ...(((list.result as { ids?: string[] } | undefined)?.ids ?? []).filter((id) => id !== entry.id))];
        for (const old of ids.slice(STAGE_SEEDS)) store.delete(old);
        store.put({ id: STAGE_LIST, ids: ids.slice(0, STAGE_SEEDS) });
      };
    }
    tx.oncomplete = () => db.close();
    tx.onerror = () => db.close();
  } catch {
    db.close();
  }
}
