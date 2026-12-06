# Scenarios, URL parameters and resume

Start conditions, the parameters `index.html` accepts, the automation API, time acceleration and resume on reload.

## Scenarios

| id | Start |
|---|---|
| `runway` (default) | Lined up on runway 07, engine idling, parking brake set |
| `apron` | Parked on the apron, cold and dark (battery off, engine stopped) |
| `final` | 3 NM final for runway 07 on a 3° glide path, 70 KIAS, flaps 20, trimmed |
| `cruise` | 4500 ft MSL, 110 KIAS, eastbound along the foothills with the Alps on the left (over 15 min of terrain clearance on the hold) |
| `downwind` | Left downwind for runway 07 at pattern altitude (1000 ft AGL), 90 KIAS |

## URL parameters

All are optional, for example `index.html?scenario=final&cam=chase&tod=20.5&ap=1`.

| Parameter | Meaning |
|---|---|
| `scenario=` | `runway`, `apron`, `final`, `cruise`, `downwind`; `safari` in the Cretaceous era |
| `aircraft=` | Fly this type for this page only (see [aircraft.md](aircraft.md)) |
| `era=` | `present` or `cretaceous` (Deep Time); default: the era chosen in the menu |
| `cam=` | `cockpit` (default), `chase`, `orbit`, `flyby`, `tower` |
| `tod=`, `doy=` | Local solar time in hours; day of year (default 9.5 h, day 172) |
| `cover=`, `base=` | Cloud cover 0..1 (the sky fraction an observer sees, in oktas / 8); cloud base in m MSL (default 0.35, 1500 m) |
| `cirrus=` | Cirrus deck cover 0..1, independent of `cover=` (default 0.1) |
| `vis=`, `qnh=`, `temp=` | Visibility in m; sea-level pressure in hPa; ISA deviation in K |
| `wind=dir,kt[,gust]`, `turb=` | Wind FROM, degrees true, and speed in kt; turbulence 0..1 |
| `top=` | Cloud top in m MSL, at least 100 m above a base given by `base=` or `wx=` (default: the base keeps the layer depth) |
| `wx=` | A menu weather preset, applied before the other weather parameters: `clear`, `fair`, `overcast`, `gusty`, `lowifr`, `fog`, `drizzle`, `rain`, `snow`, `thunderstorm` (`src/sim/weatherPresets.ts`) |
| `ctype=` | Low layer type: `auto` (default), `stratus`, `stratocumulus`, `cumulus`, `towering`, `nimbostratus` |
| `mid=as\|ac,cover[,altM]` | Mid-level sheet: altostratus or altocumulus, cover 0..1, altitude in m MSL (default max(4500, cloud top + 1000)) |
| `precip=type,rate` | Precipitation `drizzle`, `rain` or `snow` at a rate in mm/h 0..50; `precip=none` for none |
| `fog=topM[,visM]` | Ground fog depth above the field, 0..300 m, and the visibility inside it, 50..1000 m (default 200) |
| `cb=northKm,eastKm[,topKm[,intensity[,radiusKm[,fromDeg,kt]]]]` | A cumulonimbus cell from the airport (defaults: top 11 km, intensity 0.8, core radius 3 km, stationary); repeat for up to 4 cells; `cb=none` removes a preset's cells. Fields and accessors: [weather.md](weather.md) |
| `aloft=altFt,dir,kt[,tempC]` | A wind-aloft level: altitude in ft MSL 2700..60000, wind FROM in degrees true, speed in kt 0..250, optional temperature in deg C -90..50; repeat for up to 12 levels. An entry outside these ranges or malformed is ignored (not clamped); a repeated altitude keeps its first entry. Absent: the winds aloft are derived from the surface wind and the date; `aloft=none` alone gives no shear above the boundary layer; `aloft=none` together with levels is invalid and the whole `aloft=` parameter is ignored (derived winds). See [weather.md](weather.md), "Winds aloft and terrain effects on the wind" |
| `waves=` | Gain 0..1 on the terrain effects on the wind (mountain waves, lee shelter, valley channelling, slope winds); default 1, `waves=0` turns them off |
| `quality=` | `low`, `medium`, `high` (default), `ultra` |
| `dpr=`, `scale=` | The 3D view renders at CSS-pixel resolution (device pixel ratio capped at 1 on every quality); `dpr=2` raises the cap on a HiDPI screen, `scale=0.5..1` sets the render scale (default 0.75 on `low`, 1 otherwise; also a menu slider). The DOM UI stays at native resolution. The 3D cockpit view alone renders at up to 1.25x / 1.5x CSS pixels (never above the screen's ratio) on high and ultra: menu, Display & camera, 3D cockpit sharpness, stored as `fs.cockpitSharpness`; Auto is 1.25x on high and 1x on ultra (src/sim/displayPrefs.ts has the GPU timings). `dpr=` overrides it |
| `depth=` | `reversed` (default where `EXT_clip_control` exists: reversed-Z float depth, keeps early-Z) or `log` (logarithmic depth written per fragment) |
| `clock=0` | Freeze the local time of day (by default it runs with the simulation and its time scale) |
| `assist=0` | Keyboard assists off: no ground-steering auto-rudder (feet off the pedals on the ground) and no roll trim |
| `hud=0`, `ui=0`, `mute=1` | Hide the external-view HUD; hide every overlay; no sound |
| `ap=1` | Autoflight flies the scenario: take-off and climb (runway), approach, landing and stop (final), hold (cruise, downwind) |
| `run=<s>` | After loading, fast-forward the simulation this many seconds |
| `freeze=1` | Pause once loading and `run=` are done |
| `camPos=n,e,alt`, `camLook=n,e,alt`, `fov=` | Fixed camera in NED metres (altitude MSL) |
| `resume=0`, `resume=1` | Resume on reload: `0` neither resumes nor saves the flight; `1` resumes even when `scenario=` is given or the menu toggle is off (see below) |
| `career=1`, `career=0` | Career (present day only, [career.md](career.md)): `1` opens the Career hub at boot (what a Career type switch adds; the boot then removes it from the address, so a later reload does not open the hub again); `0` never opens it at boot and counts as an explicit start (no Career job is resumed or placed). Absent: the Career's boot plan |
| `cstore=mem`, `cstore=session` | Where the Career save is kept: `mem` in memory only (tests; a type switch is refused), `session` in sessionStorage (browser checks across a type switch). Absent: `localStorage` (`fs.career.v1`). Neither writes a Career resume block |

The Flight School's parameters (`school=`, `lesson=`, `tstore=`, `unlock=1` and others) are in
[flight-school.md](flight-school.md); `unlock=1` also unlocks the Career for the session.

`window.__ready` becomes true once the terrain around the camera is built, the mountain-wave tiles at the aircraft
have arrived from the orography worker (unless `waves=0`), and exposure has settled (each wait gives up after the
same timeout). `__sim.orography` lists the solve times of the tiles received.
`window.__sim` is the automation API: `step(s)`, `reset(id)`, `pause(bool)`, `setAutoflight(on)`,
`setCamera(mode)`, `setFixedCamera(pos, look)`, `setWeather({...})` (including `cirrusCover` and the optional
fields of [weather.md](weather.md); a `cloudBaseM` without `cloudTopM` keeps the layer depth), `summary()`,
`errors`, `depthMode`, `warmUpMs`, and the live objects (`ctx`, `physics`, `flightModel`, `autoflight`,
`autopilot`, `systems`, `post`, `cloudShadows`). `__sim.autoflight.targetAltitude` is the held altitude (m MSL,
NaN when not holding). `__sim.training` drives the Flight School and `__sim.career` the Career
([career.md](career.md), "Automation").

## Menu and time acceleration

The menu (Escape) has tabs for the flight (scenarios, autopilot, cabin dome light, keyboard assists, simulation
rate with the rate actually achieved), weather (presets, including radiation fog, low stratus and drizzle, rain,
snow and thunderstorm; wind, gusts, turbulence, a winds-aloft table of nine levels (3000 to 39000 ft) whose empty
fields show the derived winds and temperatures, "Fill from derived" and "Clear (derived)" (an edit that would make
more than 12 levels, counting levels from the URL at other altitudes, is refused with a message), the mountain-wave gain,
cloud cover and base, cirrus, visibility, cloud type, mid-level
sheet cover, altitude and kind, precipitation type and rate, ground fog depth and visibility, storm cells placed
from the aircraft, temperature, QNH), time of day and date, display (quality, render scale, camera, HUD), the controls
reference and joystick setup.

Time acceleration (menu, up to 16x) keeps the display smooth: above 4x the airborne flight model runs at
120 Hz (60 Hz above 8x; full rate whenever a wheel is near the ground), and the physics gets at most 8 ms of
CPU per frame; if that is not enough the simulation runs slower than asked (`ctx.achievedTimeScale`, and a
toast) rather than the frame rate collapsing. The local clock and sun run with simulated time. A scenario
restart from the menu or Shift+R and a graphics-quality change fade to a curtain and hold the simulation
while the trim, the shader compiles and the terrain rebuild happen, instead of freezing mid-flight. All
shader variants for the cockpit and exterior views are compiled and linked behind the loading screen.

## Resume on reload

A reload (browser refresh, dev-server reload, a lost-and-restored WebGL context) continues the
flight instead of going back to the runway. While flying, about once a second and again on pagehide,
beforeunload and when the tab is hidden, the simulator writes a 2.4 kB snapshot to `localStorage`
(`fs.resume.snapshot`). It holds the flight-model clock and rigid-body state, the engine, propeller, fuel per
tank and battery, the surface and flap positions, every pilot control (trim, mixture, brakes, lights, switches,
knobs), the weather and time of day, the camera, graphics quality, scenario and the autopilot's modes and
targets. On boot it is restored through the flight model's own API (`src/sim/resume.ts`,
`SimPhysics.restore`), and a toast says "Resumed flight from m:ss ago". Shift+R or the menu still restarts the
scenario. The flight resumes only when the URL has no `scenario=` (or has `resume=1`) and the menu's "Resume
where I left off on reload" toggle (Flight tab, on by default) is on. A snapshot is not resumed if it
is more than 12 hours old, from a crashed aircraft, or from one parked with the engine off; corrupt or
older-format snapshots are ignored. A restart from the menu or Shift+R marks the snapshot so that a reload
starts that scenario fresh, until the new flight has run for 5 s. When the flight resumes, the snapshot's
weather, camera and quality take precedence over the URL's; the simulation rate restarts at 1x. Snapshots are
schema 6 (`weather.windsAloft` and `weather.mountainWaves`); a schema 5 or older snapshot is read with the derived
winds aloft and the full terrain effects, so an aircraft resumed in flight can see a step in airspeed (owner
decision).
`__sim.resume` exposes the boot decision, `save()`, `stored()` and `clear()`. Measured in the real app after
45 s of cruise on the autopilot: position, altitude, heading, attitude, rpm, flaps, trim, weather, camera and
autopilot mode come back exactly (airspeed within 0.25 kt, as the pitot and aerodynamic lags restart), and the
flight continues without a jump. Airborne, a resumed flight stays within millimetres of an uninterrupted one
over 10 s; resumed mid take-off roll it drifts about 2 m in 10 s, because the tyre states restart from rest.
A Career job in progress writes its own block into the snapshot, so a reload resumes the job with the flight
([career.md](career.md), "Persistence, boot and reloads").

## Aircraft switch

Choosing another type in the menu's aircraft chooser (or `commands.setAircraft`, or `__sim.swapAircraft(id)`)
switches it in place: the world stays loaded and the flight carries on in the new type
(`Simulator.swapAircraft`). What a switch keeps: the position, velocity, attitude and body rates exactly (in the
air; on the ground the new type stands on its own wheels or skids at the same north/east and heading, rolling at
the same ground speed), the clock, the weather and time of day, the radios and their tuning, the altimeter
setting, heading bug and OBS, the camera mode, the time scale, the keyboard assists and the mouse-yoke mode, the
stations' memory of you and the traffic (no reset; the callsign on the radio becomes the new type's registration),
and an engaged autopilot (re-engaged holding what it finds, in the air). What
it does not: the new type is trimmed at the old airspeed and flight path, clamped into its own envelope (a toast
lists what was clamped), with its typical payload, the old fuel fraction and the switch positions of the phase;
gyros are spun up when the engines run; every held key is let go. The physics side is `SimPhysics.setAircraft`
(`src/sim/aircraftSwap.ts`); the shell rebuilds the aircraft model (with its panel textures and livery bake), the
instrument panel, the cameras' eye point, the post pipeline's radius and cabin box, the input and sound
profiles, the UI (HUD, hints, control widget, checklist, fixed panel, cockpit clicks, menu and key list,
autopilot link), the R22 demonstrations, the Flight School's instructor-pilot and the cloud-shadow and floodlight
patches. Nothing kept from boot points at the old type: the Flight School, the radio and the Career read the panel
and the type live. No `reset` event is sent (the radio, the traffic and the Career would take it for a new flight).

The new type's definition and presentation are loaded lazily, as at boot, while the old type flies on (the menu
holds the simulation while it is open). The rebuild then runs with the simulation held. A type not built yet in
this session, or whose rebuild was measured above 200 ms, goes behind a short curtain with a shader warm-up; a
quick one does not. Afterwards the choice is stored (`fs.aircraft`), the address becomes the one a reload would
have used (no `aircraft=`, `scenario=`, `resume=`, `ap=`, ...) and the flight is saved under the new type, so F5
resumes it there. A switch keeps the menu from asking "Leave this flight?" (`commands.aircraftHotSwap()`); it closes
the menu, and a toast names the new type.

The reload of old is still used, unchanged, when a switch in place could break something: a lesson in any phase,
a placed Career job or one being placed, the Career's or the Flight School's own type switch (`open:`), an R22
demonstration, a curtain already up, a crashed aircraft, another switch under way, or the new type's chunks failing
to load. The menu asks first for a lesson or a job, as before. A type the physics cannot build leaves the old one
flying, with a toast.

`node scripts/swap-check.mjs` checks it in headless Chrome: a C172S in cruise switched to the R44, PA-34, C152,
C208 and back, each switch paused so position, velocity, attitude and clock compare exactly (all unchanged), then
3 s of flight against the velocity, the panel texture on the new model, the old model gone, the address and the
stored snapshot, no errors, a cockpit and an exterior picture (`--reference` adds each type booted straight into
cruise, for comparison); a switch made from the menu's chooser (no question, the menu closes, the flight goes
on); a second, paused round trip with the GPU resource and window-listener counts (no growth),
its way back forced through the quick path; F5 resuming in the type last flown; and a switch lined up on the runway
(C172S to C152 on its own wheels at the same spot and heading). Measured on the dev server (the rebuild; the whole
switch with its curtain): C172S and C152 0.28-0.33 s, 1.0-1.1 s (0.27 s by the quick path, no curtain); PA-34
1.1 s, 2.1 s and C208 1.5 s, 2.4 s the first time (their propeller maps); R44 1.6-1.7 s, 2.2-3.0 s (its model
is built on the main thread); a reload 7.7 s.

## Landing damage

A hard landing in an aeroplane damages it instead of ending the flight (`src/physics/damage.ts`, the gear's
`GearConfig.damage` block; C152, C172S, PA-38, DA20, PA-34, C208 and PC-12; the helicopters and the AH-56 are
unchanged). Past the type's limit descent velocity it is an inspection note ("Hard landing: inspection required");
harder, the nose leg bottoms and folds first. The spring and leaf main legs (C152, C172S, PA-38, DA20, C208) are
strong: they take a permanent set only at about 6 m/s mains-first at MTOW, yielding the way they flex (the wheel
moves up and outboard: that side sits lower on a wider track, with no toe change, so the aircraft hardly pulls), and
would break only beyond the 7 m/s terrain impact. The PA-38's leaf flexes up until the tyre strikes the lower wing
skin (about 5.3 m/s mains-first: a skin dent and the attach bolts to inspect, SB 1200), well short of bending. An oleo
main (PA-34, PC-12) bottoms (structural damage); past a leg's ultimate load it collapses and the aircraft settles on
that side or its nose. A propeller that touches is struck (a
tip strike at low power runs on) or digs in and stops its engine (a PT6's propeller and power turbine stop, the gas
generator runs on); wingtip, tail, nose and belly contacts at landing energy are damage, and the aircraft slides to
a stop. Terrain impact (more than about 7 m/s, or fast and steep; a wheel on the ground with the aircraft still sinking
faster than 7 m/s is one), flipping over, ditching and structural failure are still crashes, with the crash dialog.

Each new item is a SimEvents `damage` event `{ item, severity, text }` (severity `inspection`, `damage` or
`disabling`) from `SimPhysics`, which also disengages the autopilot on disabling damage. There is no dialog: a toast
per item, a DAMAGE list in the flight-cues box (one line per item, the latest), and a DAMAGED chip on the HUD and the
cockpit annunciators (amber for damage, red with the restart key once disabled; none for an inspection note
alone). A collapsed leg is drawn folded (its wheel reports at least its fold, and never sits below the ground the
aircraft rests on); a stopped propeller stands still. Disabling damage plays the crash sound at a lower level, as
does a propeller tip strike. Shift+Backspace (or the menu's Repair aircraft) repairs it where it is without a restart: on the ground it is stood back on its wheels at rest, in the air the flight goes on; seized engines are freed but stay stopped, hail damage goes too; not in a lesson, and a Career job still charges the repair. Restart (menu or Shift+R) clears it, like any new flight. The resume snapshot carries
it (`damage.landing`, beside the hail damage; no schema change, an older snapshot loads undamaged): a resumed flight
comes back with its folded legs, bent legs and seized engines, and its items listed, but no new toasts. The hot swap
is refused while the aircraft is disabled, as after a crash (the switch reloads instead); lesser damage does not
cross a switch (the new type is undamaged, as with hail). In a lesson, damage fails the landing's "Landing without
damage" row and disabling damage ends the lesson as a crash does (a dual lesson on its own crash panel); in the
Career it is priced at settlement ([career.md](career.md), "Settlement").

**Instant replay** (`src/sim/replay.ts`, Shift+P, the menu's Flight tab, the crash dialog's "Watch replay"): the last
90 s of the flight as drawn, sampled at 30 Hz into a ring of state copies (`FlightRecorder`), played back from 20 s
before now. The simulation is held and nothing of the flight changes: the recorded state is written over the drawn
state only (`SimPhysics.renderState`), so the aircraft, the cameras, the panel and the sound follow the recording and
Escape puts the present back exactly. Space plays / pauses, Left / Right scrub 2 s (10 s with Shift), `,` `.` step the
speed (1/4x to 2x), C changes the view (it starts in the chase view from the cockpit); every other key is swallowed.
Traffic, weather and the time of day stand still during a replay, and a restart or an aircraft switch clears the
recording. `node scripts/replay-check.mjs` checks it in the real app; `tests/sim/replay.test.ts` the recorder.


## Ground rolling resistance

A wheel's rolling resistance (`src/physics/gear/tyre.ts`, `surfaces.ts`) has three parts, each a Coulomb torque on the
wheel like the brakes, so a stopped wheel is simply held and a parked aircraft stays still:

- **Tyre hysteresis**, from the tyre's own deflection: `Crr = HYSTERESIS * sqrt(deflection / diameter)`,
  `HYSTERESIS` 0.145 (the pressure centre about 7 % of the contact half-length ahead of the axle; Wong, "Theory of
  Ground Vehicles"; Clark, "Mechanics of Pneumatic Tires"). The deflection is the gear's tyre spring under the
  present load, so a soft, lightly inflated tyre or a heavy load gives more, a hard tyre or a wing carrying weight
  less. Light types on dry pavement come to about 0.03-0.035 (Raymer, "Aircraft Design", table 17.1: 0.03-0.05,
  brakes off). The C208's and PC-12's high-ply tyres use `TURBOPROP_HYSTERESIS` 0.08 (and a breakaway scaled with
  it): about 0.022 at their static deflection, Torenbeek's 0.02 for transport tyres near rated deflection (table
  5-6). Their tyre springs follow from inflation pressure and size, 2.3 p sqrt(w D) (Raymer 11.3): C208 6.50-10 at
  60 psi 304 kN/m and 22x8.00-8 at 40 psi 214 kN/m (pressures ESTIMATES); PC-12 8.50-10 and 17.5x6.25-6 at 60 psi
  (TCDS) 354 and 253 kN/m.
- **The surface** (`SurfaceProperties.rollingDrag`): nothing on pavement; dirt 0.015, gravel 0.01, compacted snow
  0.04, mown grass 0.045 (totals about 0.05, 0.045, 0.075 and 0.075-0.08; Raymer: firm dirt 0.04, hard turf 0.05,
  soft turf 0.07, wet grass 0.08; Torenbeek table 5-6: short grass 0.05, long grass 0.10).
- **Breakaway**: a tyre that has stood takes a set and the bearings and seals stick, so starting to roll takes more
  than keeping rolling: an extra `BREAKAWAY * sqrt(deflection / diameter)` (`BREAKAWAY` 0.1, about 0.02-0.025 on a
  light type) at rest, gone by 0.6 m/s of wheel speed. ESTIMATE, set to the owner's "a bit of effort to move".

Measured (calm, level, maximum weight; `HYSTERESIS` 0.145 / `BREAKAWAY` 0.1):

| | C152 | C172S | PA-38 | DA20 |
|---|---|---|---|---|
| Engine-off deceleration, pavement / grass, g | 0.033 / 0.076 | 0.036 / 0.080 | 0.032 / 0.074 | 0.037 / 0.081 |
| Idle from rest, pavement and grass | stays | stays | stays | stays (pavement: just; 1110 rpm breaks away) |
| Throttle to break away from rest, pavement / grass, rpm | 1080 / 1400 | 1190 / 1590 | 1000 / 1320 | 1110 / 1430 |
| Static thrust at idle, N (fraction of weight) | 175 (0.024) | 273 (0.024) | 192 (0.026) | 477 (0.061) |
| Coasting at idle from 12 kt on pavement | stops in 52 s | 48 s | 68 s | accelerates to about 25 kt |

The DA20's idle (1020 rpm, AFM) gives about 480 N of static thrust, 0.061 of its weight, against about 0.036 rolling
once moving: once rolling at idle on pavement it runs up to about 25 kt (the real aircraft is known for needing the
brakes on the taxi; see docs/known-issues.md). On grass it stays put at idle, calm or into a 10 kt wind.

## Sound

Sound starts on the first click, tap or key press (browsers allow audio only after a user gesture). It needs a
secure page: http://localhost, or HTTPS when flying from another device on the network (`npm run dev:https`);
opened by IP address over plain http there is no sound and a message says why. If the browser stops the sound
on its own (a phone call, the screen lock, another app taking the audio on a phone or tablet), it comes back
by itself or on the next tap. On an iPhone or iPad the simulator asks for media playback, so the ring/silent
switch does not mute it (Safari 16.4 and later). F8 shows the state of the audio path under the frame time.
