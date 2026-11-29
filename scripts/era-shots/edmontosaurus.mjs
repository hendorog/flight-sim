// scripts/shot-era.mjs plugin: the Edmontosaurus close-up tier (species/edmontosaurus.hero.ts).
// Contract (see shot-era.mjs's header): export default (h) => [{ name, label, page, evalJs?, wait? }, ...], names
// unique across all plugins. Run just these: node scripts/shot-era.mjs --plugins edmontosaurus --out <dir>
//
//   edmo-hero-*     dev/fauna.html at the close-up tier (lod=3): the walk and run strips, graze and alert (side and
//                   3/4), the head and the feet up close
//   edmo-near-N     in the sim, a camera N m off a river-herd animal's flank at head height, looking at its head
//                   (waits for the close-up build, then pauses); -lod0 = the same view with the close-up switched off

const DEV = 'dev/fauna.html?species=edmontosaurus&freeze=1&t=1.3&tod=10.5';
// The exhibit stands at (0, 0) facing east on ground 120 m (dev/fauna.ts); cam / look are north, east, up.
const SIDE = 'strip=0&cam=-15,0.5,123&look=0,0.5,122';
const Q34 = 'strip=0&cam=-6,9,124&look=0,3.5,122';
const HEAD = 'strip=0&cam=-2.2,6.0,123.0&look=0,5.0,122.6';
const FEET = 'strip=0&cam=-2.6,2.2,120.7&look=0,1.4,120.25';

/**
 * A camera `dist` m off a river-herd animal's flank (the side away from the herd's centre), level with its head,
 * looking at the head; waits for the close-up tier. With `lod0` the close-up is switched off first (comparison).
 */
const NEAR = (dist, lod0 = false) => `
  await until(() => f.riverHerd >= 0, 20000);
  const h = f.riverHerd, cap = H.memberCap;
  // The member nearest the herd's edge (fewest neighbours within 6 m), so the view is clear.
  let k = 0, best = 1e9;
  for (let j = 0; j < H.size[h]; j++) {
    const i = h * cap + j; let c = 0;
    for (let q = 0; q < H.size[h]; q++) { const o = h * cap + q; if (q !== j && Math.hypot(H.mN[o] - H.mN[i], H.mE[o] - H.mE[i]) < 6) c++; }
    if (c < best) { best = c; k = j; }
  }
  const i = h * cap + k;
  const place = () => {
    const yaw = H.yaw[i], fn = Math.cos(yaw), fe = Math.sin(yaw), ln = Math.sin(yaw), le = -Math.cos(yaw);
    // The side away from the herd's centre.
    const s = (H.mN[i] - H.cN[h]) * ln + (H.mE[i] - H.cE[h]) * le >= 0 ? 1 : -1;
    // Where the head is: high and forward when alert or moving, at the ground when grazing (the hadrosaur pose).
    const g = (1 - Math.min(1, H.blend[i])) * (1 - H.alert[i]);
    const fwd = 4.6 - 0.6 * g, hh = H.mH[i] + 2.5 - 1.95 * g;
    const hn = H.mN[i] + fwd * fn, he = H.mE[i] + fwd * fe;
    sim.setFixedCamera([hn + s * ${dist} * ln + 0.3 * ${dist} * fn, he + s * ${dist} * le + 0.3 * ${dist} * fe, hh + 0.25 + 0.5 * g], [hn - 0.6 * fn, he - 0.6 * fe, hh]);
  };
  place();
  const draw = () => (f.draws || []).find((d) => d.species === 'edmontosaurus');
  const built = await until(() => draw() && draw().heroState >= 2, 30000);
  if (${lod0}) draw().heroState = 3;
  await sleep(200);
  place();
  await sleep(120);
  place();
  sim.pause(true);
  await sleep(900);
  const d = draw();
  const tier = d && d.hero && d.hero.count > 0 ? 'close-up' : d && d.lod[0].count > 0 ? 'LOD0' : 'other';
  return { label: ' (' + tier + (built ? '' : ', close-up not built') + ', member ' + k + ' alert ' + H.alert[i].toFixed(2) + ' gait ' + H.blend[i].toFixed(2) + ')', tier };`;

export default function shots(h) {
  const near = (n, label, js) => ({ name: n, label, page: `${h.CRET}&tod=10.5&ui=0`, evalJs: h.timed(js), wait: 0, timeout: 120000 });
  return [
    { name: 'edmo-hero-walk', label: 'Edmontosaurus close-up, walk strip (one stride, 6 phases)', page: `${DEV}&lod=3&gait=1&strip=6`, wait: 1500 },
    { name: 'edmo-hero-run', label: 'Edmontosaurus close-up, run strip (one stride, 6 phases)', page: `${DEV}&lod=3&gait=2&strip=6`, wait: 1500 },
    { name: 'edmo-hero-graze', label: 'Edmontosaurus close-up, grazing, 3/4', page: `${DEV}&lod=3&gait=0&alert=0&${Q34}`, wait: 1500 },
    { name: 'edmo-hero-alert', label: 'Edmontosaurus close-up, alert, side', page: `${DEV}&lod=3&gait=0&alert=1&${SIDE}`, wait: 1500 },
    { name: 'edmo-hero-head', label: 'Edmontosaurus close-up, the head at 2.3 m', page: `${DEV}&lod=3&gait=0&alert=1&${HEAD}`, wait: 1500 },
    { name: 'edmo-lod0-head', label: 'Edmontosaurus LOD0, the head at 2.3 m (comparison)', page: `${DEV}&lod=0&gait=0&alert=1&${HEAD}`, wait: 1500 },
    { name: 'edmo-hero-feet', label: 'Edmontosaurus close-up, the feet', page: `${DEV}&lod=3&gait=0&alert=1&${FEET}`, wait: 1500 },
    near('edmo-near-3', 'Edmontosaurus head at 3 m in the sim, paused', NEAR(3)),
    near('edmo-near-3-lod0', 'Edmontosaurus head at 3 m, LOD0 (comparison)', NEAR(3, true)),
    near('edmo-near-6', 'Edmontosaurus head at 6 m in the sim, paused', NEAR(6)),
    near('edmo-near-6-lod0', 'Edmontosaurus head at 6 m, LOD0 (comparison)', NEAR(6, true)),
    near('edmo-near-15', 'Edmontosaurus at 15 m in the sim, paused', NEAR(15)),
    near('edmo-near-85', 'Edmontosaurus at ~90 m (just inside the close-up range)', NEAR(85)),
    near('edmo-near-85-lod0', 'Edmontosaurus at ~90 m, LOD0 (the switch)', NEAR(85, true)),
  ];
}
