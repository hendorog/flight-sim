// Probe: CPU profile of a seeded world build from a handed-over model with its stages (the warm path). SEED=42.
import { it } from 'vitest';
import { Session } from 'node:inspector/promises';
import { setWorldSeed } from '../../src/world/worldSeed';
import { provideSeededModel, seededModel } from '../../src/world/terrain/heightfield';
import { stageStats } from '../../src/world/terrain/buildStages';

it('warm build profile', async () => {
  const seed = Number(process.env.SEED ?? 42);
  setWorldSeed(seed);
  const model = structuredClone(seededModel()!);
  setWorldSeed(0);
  provideSeededModel(model);
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 500 });
  await session.post('Profiler.start');
  const t0 = performance.now();
  setWorldSeed(seed);
  const total = performance.now() - t0;
  const { profile } = await session.post('Profiler.stop');
  const dt = profile.timeDeltas ?? [];
  const self = new Map<number, number>();
  profile.samples?.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (dt[i] ?? 0) / 1000));
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const name = (n: (typeof profile.nodes)[number]) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber + 1}`;
  const incl = new Map<number, number>();
  const walk = (id: number): number => { let t = self.get(id) ?? 0; for (const k of byId.get(id)!.children ?? []) t += walk(k); incl.set(id, t); return t; };
  walk(profile.nodes[0].id);
  const agg = (m: Map<number, number>) => {
    const a = new Map<string, number>();
    for (const [id, t] of m) { const k = name(byId.get(id)!); a.set(k, (a.get(k) ?? 0) + t); }
    return [...a].sort((x, y) => y[1] - x[1]).slice(0, 30).map(([k, t]) => `${t.toFixed(0).padStart(7)} ms  ${k}`).join('\n');
  };
  let bytes = 0;
  const size = (v: unknown): void => { if (ArrayBuffer.isView(v)) bytes += v.byteLength; else if (v && typeof v === 'object') for (const x of Object.values(v)) size(x); };
  size(model.stages);
  process.stdout.write(`\nWARM seed ${seed}: total ${total.toFixed(0)} ms; taken ${stageStats.taken.join(', ')}; stage payload ${(bytes / 1e6).toFixed(1)} MB\n-- self\n${agg(self)}\n-- inclusive\n${agg(incl)}\n`);
  provideSeededModel(null);
  setWorldSeed(0);
}, 900000);
