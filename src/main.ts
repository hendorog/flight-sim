// Simulator entry point. Everything lives in src/sim; see Simulator.ts for the boot order and frame loop
// and params.ts for the URL parameters.
//
// A seeded world's macro model (src/world/terrain/macroCache.ts) is read from this browser's cache or worked out
// first, in one worker, and handed to the world build the Simulator's constructor starts (and from there to the
// terrain workers). modelcache=0 in the URL skips reading the cache (cold-load measurements).

import { showBootError } from './sim/overlays';
import { Simulator } from './sim/Simulator';
import { parseParams } from './sim/params';
import { chooseSeed } from './sim/seedChoice';
import { chooseEra } from './sim/eraChoice';
import { browserStore } from './sim/resume';
import { prepareSeededModel, rememberSeededModel } from './world/terrain/macroCache';
import { providedSeededModel } from './world/terrain/heightfield';
import { prestartPool } from './world/terrain/workerPool';
import type { WorkerSetup } from './world/terrain/terrainWorker';
import { prestartOrography } from './sim/weather/orographyPrefetch';

async function start(): Promise<void> {
  const tStart = performance.now();
  const params = parseParams(location.search);
  const store = browserStore();
  const seed = chooseSeed(params, store).seed;
  if (seed !== 0) {
    const note = document.createElement('div');
    note.textContent = 'Shaping the land';
    note.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#000;color:#bbb;font:16px system-ui,sans-serif';
    document.body.append(note);
    const t0 = performance.now();
    const prep = await prepareSeededModel(seed, chooseEra(params, store).id, new URLSearchParams(location.search).get('modelcache') !== '0');
    // (For the automation API and boot measurements.)
    (window as unknown as { __terrainModel?: unknown }).__terrainModel = { ...prep, totalMs: performance.now() - t0 };
    console.info(`[boot] terrain model for seed ${seed}: ${prep.source}, ${Math.round(performance.now() - t0)} ms`);
    // The workers build their copies of the world while this thread builds its own (the Simulator's constructor),
    // not after it: started here, with the model just prepared, and each one begun before this thread blocks.
    const setup: WorkerSetup = { kind: 'setup', town: null, era: chooseEra(params, store).id, seed, snowShift: params.snowShift ?? 0, model: providedSeededModel() };
    await Promise.all([prestartPool(setup), prestartOrography(setup)]);
    note.remove();
  }
  const t1 = performance.now();
  const sim = new Simulator();
  // (Boot measurements: when the script started and how long the constructor's world build took on this thread.)
  (window as unknown as { __bootStart?: unknown }).__bootStart = { scriptAt: tStart, worldBuildMs: performance.now() - t1 };
  // (A stale cache entry was not used: store the cells the build worked out.)
  rememberSeededModel();
  await sim.boot();
}

start().catch((err: unknown) => {
  console.error('[sim] boot failed', err);
  showBootError(err);
});
