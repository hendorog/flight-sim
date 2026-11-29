// scripts/shot-era.mjs plugin: the azhdarchid-rig pterosaurs' close-up tier (Quetzalcoatlus, the small azhdarchid,
// the Pteranodon; species/azhdarchid.hero.ts). Run just these: node scripts/shot-era.mjs --plugins azhdarchid --out <dir>
//
//   ptero-dev-*     dev/fauna.html at lod=3 (close-up) and lod=0 (LOD0) side by side in name: standing (wings folded)
//                   from the side, the head and the feet at ~2.5 m, the folded hand, the walk and launch strips, the
//                   flap from above and the glide from below at ~10 m (Quetzalcoatlus; the Pteranodon and the small
//                   azhdarchid's heads and a flap)
//   ptero-near-*    in the sim: a camera 3 / 6 m off a standing Quetzalcoatlus's left at head height (waits for the
//                   close-up's worker build, then pauses); -lod0 forces LOD0 for comparison. The label names the tier.

// The dev page's hero stands at (0, 0) facing east on ground 120 m; airborne it flies 8.4 m up (dev/fauna.ts).
// Camera and look points are authored for the Quetzalcoatlus (scale 1) and scaled about the hero's feet for the others.
const SCALE = { quetzalcoatlus: 1, pteranodon: 6.5 / 10.5, azhdarchidSmall: 0.43 };
const scaleView = (q, k) =>
  q.replace(/(cam|look)=([-\d.]+),([-\d.]+),([-\d.]+)/g, (_m, key, n, e, u) => `${key}=${(+n * k).toFixed(2)},${(+e * k).toFixed(2)},${(120 + (+u - 120) * k).toFixed(2)}`);
const dev = (sp, lod, q) => `dev/fauna.html?species=${sp}&lod=${lod}&freeze=1&t=1.3&tod=10&${scaleView(q, SCALE[sp])}`;
const STAND = 'gait=0&strip=0';
const VIEWS = {
  side: `${STAND}&cam=-8,1,123.5&look=0,0.5,122.6`,
  head: `${STAND}&cam=-2.2,2.4,124.9&look=0,2.4,124.5`,
  head34: `${STAND}&cam=-1.6,4.2,125.4&look=0,2.6,124.4`,
  feet: `${STAND}&cam=-2.6,0.3,121.0&look=0,0.3,120.3`,
  hand: `${STAND}&cam=-1.9,1.6,120.8&look=0,0.6,120.25`,
  walk: 'gait=1&strip=5',
  launch: 'action=launch&strip=5',
  flap: 'action=flap&strip=0&cam=-7,-3,134&look=0,0,128.4',
  glide: 'action=glide&strip=0&cam=-8,-2,124.5&look=0,0,128.4',
};

/** A standing Quetzalcoatlus (flyer pool, mode stand), the camera `dist` m off its left at head height. */
const NEAR = (dist, lod0 = false) => `
  const R0 = await import('/src/world/fauna/roster.ts');
  const species = (k) => R0.ROSTERS.cretaceous.entries[F.entry[k]].species;
  let i = -1;
  await until(() => { for (let k = 0; k < F.capacity; k++) if (F.active[k] && F.mode[k] === 0 && species(k) === 'quetzalcoatlus') { i = k; return true; } return false; }, 30000);
  if (i < 0) return { label: ' (no standing Quetzalcoatlus)' };
  const place = () => {
    const hd = F.heading[i], sc = F.scale[i];
    const fn = Math.cos(hd), fe = Math.sin(hd), ln = Math.sin(hd), le = -Math.cos(hd);
    // Aim between the head (~2 m ahead of and ~2.4 m above the centre of mass at scale 1) and the shoulders.
    const hn = F.n[i] + 1.6 * sc * fn, he = F.e[i] + 1.6 * sc * fe, ha = F.alt[i] + 1.6 * sc;
    sim.setFixedCamera([hn + ${dist} * ln + 0.3 * ${dist} * fn, he + ${dist} * le + 0.3 * ${dist} * fe, ha + 0.3], [hn, he, ha]);
  };
  place();
  const draw = () => (f.draws || []).find((d) => d.species === 'quetzalcoatlus');
  const built = await until(() => draw() && draw().heroState >= 2, 40000);
  if (${lod0}) draw().heroState = 3;
  await sleep(200);
  place();
  await sleep(250);
  sim.pause(true);
  await sleep(900);
  const d = draw();
  const tier = d && d.hero && d.hero.count > 0 ? 'close-up' : d && d.lod[0].count > 0 ? 'LOD0' : 'other';
  return { label: ' (' + tier + (built ? '' : ', close-up not built') + ', mode ' + F.mode[i] + ')', tier };`;

export default function shots(h) {
  const out = [];
  for (const [view, q] of Object.entries(VIEWS))
    for (const lod of [3, 0]) out.push({ name: `ptero-dev-quetz-${view}-${lod === 3 ? 'hero' : 'lod0'}`, label: `Quetzalcoatlus ${view}, ${lod === 3 ? 'close-up' : 'LOD0'}`, page: dev('quetzalcoatlus', lod, q), wait: 3000 });
  for (const sp of ['pteranodon', 'azhdarchidSmall'])
    for (const view of ['head', 'head34', 'side', 'flap'])
      for (const lod of [3, 0]) out.push({ name: `ptero-dev-${sp}-${view}-${lod === 3 ? 'hero' : 'lod0'}`, label: `${sp} ${view}, ${lod === 3 ? 'close-up' : 'LOD0'}`, page: dev(sp, lod, VIEWS[view]), wait: 3000 });
  for (const [dist, lod0] of [[3, false], [3, true], [6, false], [6, true]])
    out.push({ name: `ptero-near-${dist}${lod0 ? '-lod0' : ''}`, label: `Quetzalcoatlus at ${dist} m in the sim${lod0 ? ', LOD0' : ''}`, page: `${h.CRET}&tod=10.5&ui=0`, evalJs: h.timed(NEAR(dist, lod0)), wait: 0, timeout: 120000 });
  return out;
}
