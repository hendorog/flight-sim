// Probe: what building terrain tiles costs in a world (SEED, default 42): ms per tile by level around the home field,
// and a CPU profile of the builds (self and inclusive time by function).
import { it } from 'vitest';
import { Session } from 'node:inspector/promises';
import { setWorldSeed } from '../../src/world/worldSeed';
import { buildTile } from '../../src/world/terrain/tileBuilder';
import { AIRPORT } from '../../src/core/world';

it('tile build profile', async () => {
  const seed = Number(process.env.SEED ?? 42);
  setWorldSeed(seed);
  const leaf = Number(process.env.LEAF ?? 128), grid = Number(process.env.GRID ?? 32);
  const c = AIRPORT.runway.center;
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 500 });
  await session.post('Profiler.start');
  let out = '';
  for (const level of [0, 2, 4, 6]) {
    const size = leaf * 2 ** level;
    const t0 = performance.now();
    let n = 0;
    for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) { buildTile({ level, ix: Math.floor(c.east / size) + di, iz: Math.floor(c.north / size) + dj, grid, leafSize: leaf }); n++; }
    out += `level ${level} (${size} m): ${((performance.now() - t0) / n).toFixed(1)} ms/tile\n`;
  }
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
    return [...a].sort((x, y) => y[1] - x[1]).slice(0, 26).map(([k, t]) => `${t.toFixed(0).padStart(7)} ms  ${k}`).join('\n');
  };
  process.stdout.write(`\nPROFILE seed ${seed}\n${out}-- self\n${agg(self)}\n-- inclusive\n${agg(incl)}\n`);
  setWorldSeed(0);
}, 600000);
