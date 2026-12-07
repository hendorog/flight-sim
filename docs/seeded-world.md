# Seeded world: design

Goal (owner, 2026-10-29): a world generated from a seed, with the usual features (airfields, towns, roads, forests,
trees, shelterbelts, rivers, hills, mountains), and the same for the Cretaceous era and its dinosaurs.

## Ground rules

- **Seed 0 is today's hand-tuned world, byte for byte.** `tests/era/presentGuard.test.ts` pins it; a guard failure
  while working on seeds is a seed-0 regression to fix, not a fixture to re-pin.
- **Everything new is a pure function of (seed, place)**, so it can run at load or when streamed in, in any thread,
  and give the same answer. No hand-placed constants and no committed bakes for seeds other than 0.
- **CPU and GPU twins stay in step.** The ground shader recomputes fields, plantations and roads; whatever the
  workers compute from a seed, the shader must compute the same way (`hashGlsl()` is the pattern).

## Step 2: seed plumbing (done, `5df9cdc`)

`?seed=n` → `src/world/worldSeed.ts`, set by the Simulator right after the era, by the dev harness and in the
terrain workers' setup message.

| Seeded now | How |
|---|---|
| Hills, coast, mountain range, woods, moisture, plantation estates | gradient-noise permutation table reseeded (`noise.ts`) |
| Field pattern, plantation compartments, tree placement | salt on the integer hash, CPU (`hash2i`) and GPU (`hashGlsl()`) |
| Lakes and rivers | rebuilt against the new terrain (`heightfield.ts`, `onWorldSeed`) |
| Town and villages' random streams | `seeded(n)` on the `rng` seeds |

| Still fixed for every seed | Why |
|---|---|
| The large-scale layout: coast about 21 km south, range to the north, the valley along the runway | the coast/range/valley profile in `naturalHeight` is hand-shaped around the airfield |
| The river's course and the four lakes' positions | hand-placed axis; the meanders are a seed-0 bake |
| The airfield | hand-built, and its layout is used by the physics, ATC and the lessons |
| Roads, villages, bridges | a seed-0 bake; switched off for other seeds until step 4 |

## Measured costs (node, one thread)

- Meander growth for one 60 km river: about 6 s.
- Road planning for the 35 km around the field (5 villages): about 4 s. The planner already runs unchanged for other
  seeds.

Neither can run on the main thread at load. Both go in workers, with results cached per seed (IndexedDB) so a
seed's second load is instant.

## Step 3: regions and generated rivers

**Two scales of region.**

- **Provinces, 64 km.** Drainage, coast and ranges. Each province has a coarse height lattice (1 km) from the same
  `naturalHeight`, and its river network is traced on that lattice: flow accumulation, rivers where the catchment
  passes a threshold, each running downhill to the sea or out of the province.
- **Districts, 16 km.** Settlements, roads and airfields, generated when the aircraft comes within about 30 km.

**Rivers across province edges.** Each province is traced over a 3 × 3 window of provinces (its own plus its
neighbours), so a river leaving one province arrives in the next at the same point. Both sides trace the same window
contents, so this holds without passing messages between them. Rivers are then meandered per reach in a worker (the
existing `meander.ts`, seeded by the reach), coarse first and refined in the background. The ground carving
(`heightfield.ts` valley/channel profile) already works from any polyline.

**Seed 0 keeps today's river.** The generated network applies only to other seeds, at first. Later, seed 0 could
gain tributaries that join the hand-placed river, if wanted.

## Step 4: settlements and roads per district

- Sites per district: one town for every few districts, villages, farmsteads. The existing rules (flat, dry, off
  the floodplain, out of the woods and estates, clear of airfields) are already written as pure functions.
- Roads: the existing planner (cost grid, tree from the largest settlement, gravel loops) per district, plus **edge
  portals**: points on each shared district edge, chosen by hash and the terrain, where a road crosses into the next
  district. Each side routes to the same portal, so roads join across edges without seams.
- Bridges and villages as today. The ground shader's road tables grow to a streamed set (one table per loaded
  district).

## Step 5: generated airfields

A kit of three: a grass strip (600–900 m), a small sealed aerodrome (900–1,400 m, a few hangars), and a regional
field (1,600–2,000 m, a terminal, lights).

- **Siting:** flat ground along the prevailing wind, clear approach corridors, away from towns.
- **Terrain:** the flattening and approach protection (`airportBlend`, `approach`) generalised from one airfield to
  a list.
- **Scope:** the home airfield stays the hand-built one at the origin. Making the generated fields work with the
  navaids, ATC and lessons is a separate later step; to begin with they are scenery you can land at.

## Step 6: the Cretaceous on top

Same seed and same macro terrain. The era's river network follows from step 3's tracing (its scenery is already
placed along "the river's earlier course"). Herds and the volcano are placed by district, like the settlements.

## Owner's answers and the order now (2026-10-30)

- Long term: a whole planet generated from the seed as you fly, with the variety of real landscapes. Not now.
- Now: flying between airports, with ATC and other traffic to follow, so the world has to be big enough for real
  legs between fields.
- Yes to a seed box with a "random" button in the menu. Yes to seed 0 growing villages and roads past today's 15 km
  (the present guard re-pins as it grows, each re-pin its own commit).
- Not answered, so taking the defaults: every seed starts at the home field at the origin, and districts are 16 km.

Order: the seed box (small); generated airfields (step 5, brought forward: a registry whose first entry is today's
field, sited by the seed 15-40 km out, terrain flattening and approach protection per field, drawn on the map);
then growing seed 0's villages and roads out to the new fields (step 4). Generated rivers and provinces (step 3)
and the Cretaceous on top (step 6) wait.

## Where it stands (2026-10-30)

Done on this branch: the seed box, eight generated airfields per seed, seed 0 grown to 41 villages and roads to
every field, starting at a generated field, GPS direct-to and night lighting at the sealed fields.

Owner's choice: roads and villages stay at seed 0 only for now. Other seeds get their airfields but no roads or
villages. Running the road planner for any seed (about 12 s, in a worker while the world loads, cached per seed) is
parked; ATC and other traffic come first.

## Seeded terrain and drainage (2026-11-04, `feat/seeded-terrain`)

The owner saw that every seed shared the same river and hills (true: the river was byte-identical across seeds, the
four lakes fixed, and the coast, range and valley hand-shaped around the runway). Asked how far to go, the owner
chose the full drainage generator. What any seed but 0 now gets:

| Part | How | Where |
|---|---|---|
| Land and sea, mountain ranges, plains and hill country | broad seeded noise fields (continent 170 km, ridge-line ranges 75 km, country 38 km), turned and shifted per seed; the first of up to 400 candidate layouts whose macro fields suit (field on land, land round it, a coast or a range within 80 km) and whose ground takes a runway wins | `seededLayout.ts` |
| The home field | its own name, ICAO code, runway heading and designators, and elevation per seed (Fable Regional stays seed 0's); sited wherever the ground takes a runway: under 70 m of relief beneath the pad, on land, below 1800 m, approaches at both ends under the 4 % trim line out to 10 km, nothing in the circuit above pattern altitude; of the 18 headings that pass, the one with the least earthwork. Everything derived from it (parking, line-up, hold points, PAPIs, painted numbers, signs, ATC, the starts, the pattern altitude) follows | `homeSiting.ts`, `core/world.ts` `setHomeAirport` |
| Terrain | the same coastal profile, hills, mountains, gullies and small relief as seed 0, laid out by those fields; the home field's pad and approaches levelled as seed 0's are | `heightfield.ts` `seededNaturalHeight` |
| Drainage | 1 km lattice over +-160 km, priority flood from the sea and the edge, flow accumulation; channels from 45 km² of catchment; lines traced from each mouth, the biggest branch continuing | `drainage.ts` |
| Lakes | filled hollows 8 m deep or more and 2-80 km², as warped ellipses fitted to the hollow (bigger hollows are drained: their river cuts a gorge through the rim) | `drainage.ts`, `riverNetwork.ts` `networkLakes` |
| Rivers | courses wandered off the lattice and smoothed; width from catchment; meanders from Ferguson's disturbed periodic model (a damped oscillator at ~18 widths driven by random disturbances: loops of every size and lean) on big lowland rivers, a wander on streams; some of the widest loops cut off as oxbows; levels falling from the source, level through lakes, meeting the parent at the confluence (a tributary that drains a closed basin arrives lower than the river it joins: that river is cut down below the confluence, a gorge, instead of the tributary being held at the rim); no channel crossing itself; kept 2.5 km clear of the home runway | `riverNetwork.ts` |
| Carving and water | every valley, channel and oxbow near a point carved as seed 0's one river is; the river ribbon drawn for the whole network in 10 km chunks, broken where a river crosses a lake | `heightfield.ts` `carveNetwork`, `water.ts` |
| Cretaceous | the same network as the present day (the era's own river course is seed 0's) | `heightfield.ts` |

Seed 0 is untouched (present guard passes; the home field, its layout and markings are seed 0's). `tests/terrain/seededWorld.test.ts` sweeps five seeds.

Build stages kept (2026-12-06, `src/world/terrain/buildStages.ts`): the outputs of the network build's four most
expensive stages (the river channels, the stream trace, the stream threads, the form pass: about three quarters of the
build) go with the model the build hands on (`SeededModel.stages`). The browser's cache (`macroCache.ts`, IndexedDB)
stores them with the model's cells and a later load's build takes them, on the main thread and in every worker: the
build is then about 6 s a thread instead of 18-24 s, and seed 42 is flyable in about 18 s instead of 35 s
(`node scripts/load-time.mjs "seed=42" --runs 3`: runs 2 and 3 are warm). The first load of a seed, and the first
after any change to the terrain's source, is as before (about 45 s): the stages are stored under a hash of every file
in `src/world` and `src/core` (`vite.config.ts` terrainCode: a constant in the production build, asked of the dev
server at each load), each stage is only taken for a hash of the very inputs it was worked out from, and a world built
from them is the world built from scratch bit for bit (`tests/terrain/stageCache.test.ts`: every channel array, the
falls, the lakes and the ground at 700,000 points, two seeds and both eras). They are large (about 360 MB for seed
42): the cache keeps the three worlds stored last. Adding a stage: its whole effect must be data written after it -
watch for arrays shared with the lines (the braid twins read their line's own level array) and for what helper
closures leave behind (layRiver's floorAx).

Cost (2026-12, after the river rounds): the build is now about 18 s per thread (seed 42), spread through the river
network; the terrain and orography workers start theirs from main.ts alongside the main thread's
(workerPool.ts prestartPool), so a load is one build long, about 35 s to flyable (`node scripts/load-time.mjs
"seed=42"`; it was 49 s, and 70 s to `__ready`). Earlier figures: about 0.6-1.0 s per thread at load (drainage ~0.3 s, the river network the rest), in the main thread and
every terrain worker in parallel; a terrain sample costs the same as at seed 0. Page ready with the CPU throttled
4x (a slow laptop): seed 0 about 20 s, seed 42 about 24-26 s. The follow-up is to build the water once in a worker
and cache it per seed (IndexedDB), so the main thread and the other workers only load it.

Lakes: 36-39 per seed, each centred on its hollow and shrunk until its water stands at least 3 m over the natural
ground at its middle (a bigger ellipse reached over the rim and left the water in a pit).

Still open:

- **The drainage domain is bounded** (+-160 km): beyond it the terrain goes on but has no rivers, and catchments
  near its edge are short of their outer parts. The streamed provinces (step 3 above) remove the edge.
- **Meanders differ from seed 0's**, which were grown by the migration model and baked; seeded rivers use Ferguson's
  disturbed periodic model (irregular loops, owner asked for more variety than the sine-generated curve gave) with
  neck cutoffs, so nothing has to run for seconds at load.
- **The Flight School** flies in seed 0 for now (owner, 2026-11-04): a `lesson=` start always builds seed 0, and a
  lesson started in a seeded world reloads into it. Lessons generated per seed come later, once the world is
  refined; the route (`training/content/syllabus/route.ts`) names seed 0's lakes and town at fixed places.
- Roads and villages remain seed 0 only (owner's choice); the town is still sited by `findTownSite`.
- **The home field** (owner, 2026-11-05: "radical variety is fine"): name, code, runway heading and elevation vary;
  its position (the origin), runway length and width, apron and buildings, and the latitude do not.
- **Mountain streams over gullies**: a stream's level comes from the ground along its valley axis, so where its
  meanders swing over a narrow side gully the water can stand up to ~65 m above the gully floor for a few hundred
  metres. Found 2026-11-05; not yet addressed (present before the home field moved).
- The career's seed-7 golden boards change with the world (re-baked; seed 0's boards are unchanged).
