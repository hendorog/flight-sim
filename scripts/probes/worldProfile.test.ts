// Probe: CPU profile of one seeded world build (setWorldSeed): total ms and the functions with the most self time
// and the most inclusive time. SEED=42 (default).
import { it } from 'vitest';
import { Session } from 'node:inspector/promises';
import { setWorldSeed } from '../../src/world/worldSeed';
import '../../src/world/terrain/heightfield';

it('world build profile', async () => {
  const seed = Number(process.env.SEED ?? 42);
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 1000 });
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
  const walk = (id: number): number => {
    const n = byId.get(id)!;
    let t = self.get(id) ?? 0;
    for (const c of n.children ?? []) t += walk(c);
    incl.set(id, t);
    return t;
  };
  walk(profile.nodes[0].id);
  const agg = (m: Map<number, number>) => {
    const a = new Map<string, number>();
    for (const [id, t] of m) { const k = name(byId.get(id)!); a.set(k, (a.get(k) ?? 0) + t); }
    return [...a].sort((x, y) => y[1] - x[1]).slice(0, 28).map(([k, t]) => `${t.toFixed(0).padStart(7)} ms  ${k}`).join('\n');
  };
  process.stdout.write(`\nPROFILE seed ${seed}: total ${total.toFixed(0)} ms\n-- self\n${agg(self)}\n-- inclusive (recursion counted more than once)\n${agg(incl)}\n`);
  setWorldSeed(0);
}, 600000);
