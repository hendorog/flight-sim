// Simulator entry point. Everything lives in src/sim; see Simulator.ts for the boot order and frame loop
// and params.ts for the URL parameters.
//
// A seeded world's macro model (src/world/terrain/macroCache.ts) is read from this browser's cache or worked out
// first, in one worker, and handed to the world build the Simulator's constructor starts (and from there to the
// terrain workers). modelcache=0 in the URL skips reading the cache (cold-load measurements).

import { showBootError } from './sim/overlays';
import { aircraftSummary } from './aircraft/registry';
import { chooseAircraft } from './sim/aircraftChoice';
import { BOOT_HISTORY_KEY, BootClock, bootBucket, expectedPhases, markWarm, parseBootHistory, recordBoot, type BootKind } from './ui/bootEstimate';
import { LoadingScreen, setBootScreen } from './ui/overlays';
import { setEra } from './world/era/eraState';
import { Simulator } from './sim/Simulator';
import { parseParams } from './sim/params';
import { chooseSeed } from './sim/seedChoice';
import { chooseEra } from './sim/eraChoice';
import { browserStore } from './sim/resume';
import { prepareSeededModel, rememberSeededModel } from './world/terrain/macroCache';
import { providedSeededModel } from './world/terrain/heightfield';
import { setStageCapture } from './world/terrain/buildStages';
import { prestartPool } from './world/terrain/workerPool';
import type { WorkerSetup } from './world/terrain/terrainWorker';
import { prestartOrography } from './sim/weather/orographyPrefetch';

declare const __TERRAIN_CODE__: string;

async function start(): Promise<void> {
  const tStart = performance.now();
  const params = parseParams(location.search);
  const store = browserStore();
  const seed = chooseSeed(params, store).seed;
  const eraId = chooseEra(params, store).id;
  // The loading screen, from here to the end of the Simulator's boot (which takes it over: setBootScreen). Its bar
  // and countdown run by how long this kind of load took before on this machine (ui/bootEstimate.ts).
  setEra(eraId);
  const screen = new LoadingScreen(document.body, aircraftSummary(chooseAircraft(params, store).id).name);
  setBootScreen(screen);
  const read = (): string | null => {
    try {
      return store?.getItem(BOOT_HISTORY_KEY) ?? null;
    } catch {
      return null;
    }
  };
  const history = parseBootHistory(read());
  let kind: BootKind = 'default';
  let world: string | null = null;
  const clock = new BootClock(expectedPhases(history, bootBucket(eraId, kind)));
  // (A load spent partly in a background tab, where frames stop, says nothing of the next one.)
  let hidden = document.hidden;
  document.addEventListener('visibilitychange', () => (hidden ||= document.hidden));
  screen.onDone = (observed) => {
    if (hidden) return;
    try {
      const h = recordBoot(parseBootHistory(read()), bootBucket(eraId, kind), observed);
      store?.setItem(BOOT_HISTORY_KEY, JSON.stringify(world ? markWarm(h, world, true) : h));
    } catch {
      /* ignore */
    }
  };
  if (seed === 0) screen.timed(clock);
  else {
    const t0 = performance.now();
    // The terrain source's hash: the key the cached build stages are stored and used under (vite.config.ts).
    const fetched: string | null = import.meta.env.DEV
      ? await fetch('/__terrain-code', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : null), () => null)
      : __TERRAIN_CODE__ || null;
    const code = fetched && /^[0-9a-f]{20}$/.test(fetched) ? fetched : null;
    // The kind of load this will be is known once the cache has been read; until then, by whether this world's
    // stages were stored when it was last loaded.
    world = code ? `${seed}:${eraId}:${code}` : null;
    kind = world && history.warm.includes(world) ? 'seed-warm' : 'seed-cold';
    clock.setExpected(expectedPhases(history, bootBucket(eraId, kind)));
    screen.timed(clock);
    screen.phase('Surveying the land');
    const prep = await prepareSeededModel(seed, eraId, new URLSearchParams(location.search).get('modelcache') !== '0', code);
    const found: BootKind = providedSeededModel()?.stages ? 'seed-warm' : prep.source === 'cache' ? 'seed-model' : 'seed-cold';
    if (found !== kind) clock.setExpected(expectedPhases(history, bootBucket(eraId, (kind = found))));
    // This thread's build keeps the stages it works out, to be stored for later loads, when there is a hash to store
    // them under and the cache had none for it (with them handed over, the build takes them as they are).
    setStageCapture(!!code && !providedSeededModel()?.stages);
    // (For the automation API and boot measurements.)
    (window as unknown as { __terrainModel?: unknown }).__terrainModel = { ...prep, totalMs: performance.now() - t0, stages: Object.keys(providedSeededModel()?.stages ?? {}) };
    console.info(`[boot] terrain model for seed ${seed}: ${prep.source}, ${Math.round(performance.now() - t0)} ms`);
    screen.phase('Shaping the land');
    // (Handing the model to the workers copies it once each, which blocks this thread too.)
    await screen.settled();
    // The workers build their copies of the world while this thread builds its own (the Simulator's constructor),
    // not after it: started here, with the model just prepared, and each one begun before this thread blocks.
    const setup: WorkerSetup = { kind: 'setup', town: null, era: eraId, seed, snowShift: params.snowShift ?? 0, model: providedSeededModel() };
    await Promise.all([prestartPool(setup), prestartOrography(setup)]);
  }
  // The constructor's world build blocks this thread (seconds, in a seeded world): the screen's animations have to
  // be running on the compositor before it does.
  await screen.settled();
  (window as unknown as { __bootEstimate?: unknown }).__bootEstimate = { kind, expectedMs: Math.round(performance.now() + clock.plan(performance.now()).remainingMs) };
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
