# SkiDay

A free, personal ski-day tracker web app (PWA) for iPhone. Shows a live map with your
position, current/max speed, altitude, vertical drop and distance. Works offline on the
mountain and installs to the home screen. All tracking data stays on your device.

Open the app: **https://edisonfang57-rgb.github.io/skiday/**

## Files

| File | What it is |
|---|---|
| `index.html` | The whole app: UI, GPS tracking, 2D map (Leaflet), 3D map setup (MapLibre) |
| `winter3d.js` | The winter look for the 3D map: snow, trees, offline pack (see below) |
| `skistats.js` | Pure, portable tracking maths: trusted speed filter, drive-away watch, time breakdown (see below) |
| `skimap.js` | Pure, portable ski-map engine: fetch/parse OSM pistes & lifts, run-name matching, explored % (see below) |
| `sw.js` | Service worker: caches the app and map tiles so it works with no signal |
| `tests/winter3d.test.mjs` | Unit tests for the snow / tree maths (no browser needed) |
| `tests/skistats.test.mjs` | Unit tests for the tracking maths (no browser needed) |
| `tests/skimap.test.mjs` | Unit tests for the ski-map engine (no browser needed) |
| `tools/offline-test.mjs` | Runs the real app in a headless browser, cuts the network, checks 3D still works |

No build step and no API keys. Everything is plain HTML/JS served as static files.

## 3D winter map

Tap **3D** on the map. The view is built from three free sources: AWS Terrarium elevation
tiles (the shape of the mountain), Esri World Imagery (the photo) and OpenSnowMap (the runs).
Before, the photo was just draped over the terrain, so it looked like Google Maps 3D in
summer. Now the phone does three extra things itself:

![Before and after, using stand-in imagery](docs/3d-winter-preview.jpg)

_Screenshots from the automated test, which uses **stand-in imagery** (a fake photo drawn
from the real elevation) because the test machine couldn't reach Esri. Your phone uses the
real Esri photos, so colours and forest shapes will differ._

1. **Snow.** Every satellite tile goes through a custom `skisnow://` tile protocol. For each
   pixel the phone decides "forest, water, open ground or already snow" from its colour, then
   turns open ground (runs, meadows, rock benches) white, lets a little snow show through the
   forest, cools the summer greens, and adds a faint grain. MapLibre's terrain has no lighting,
   so white snow would look flat. A hillshade layer adds cold blue shadows and a warm sunny
   side, and there's a winter sky with fog toward the horizon.
2. **Trees.** The phone plants low-poly conifers (three stacked cones, snowy tops) wherever
   the photo looks like forest, below the treeline (2300 m by default) and off cliffs (over
   42°). They're drawn with one WebGL instanced draw call, so thousands of trees cost about the
   same as one. It plants a 3x3 block of ~1.8 km tiles around the middle of the screen (denser
   in the middle one, about 15,000 trees in total), re-plants when you move to a new tile, and
   hides them when you zoom out. Placement is seeded, so the same slope always gets the same
   trees.
3. **Offline pack.** In 3D a **Save** button downloads everything the 3D view needs for about
   3 km around the middle of the screen (elevation, photo and runs, zoom 11 to 15, plus close-up
   photo tiles near the centre). That's about 600 small tiles, roughly 10 to 15 MB. Saved tiles
   now live in their own cache, so app updates no longer wipe them.

The trees are **illustrative, not a survey**. They follow where the photo shows forest, at
realistic heights (9 to 21 m), but they aren't the actual individual trees.

### Tuning

All the numbers are in `SkiWinter3D.config` at the top of `winter3d.js`. Useful ones:

| Setting | Default | What it does |
|---|---|---|
| `snowlineM` | `0` | Metres. 0 = whole mountain snowy. Set ~1400 for a spring day at Thredbo |
| `treelineM` | `2300` | No trees above this |
| `forestLum` | `0.36` | How dark a pixel must be to count as forest. Raise it if real forests are missed |
| `openSnow` / `forestSnow` | `0.94` / `0.30` | How white open ground and forest go |
| `capNear` / `capFar` | `7000` / `1100` | Tree limits per tile. Lower them if an older iPhone stutters |
| `trees` | `true` | Turn trees off |

Add `?winter3d=off` to the URL to compare with the old plain-satellite look.

## Testing offline

**On your iPhone (the real test):**

1. Open the app online. If you had it installed already, close it and open it again once or
   twice so the new version (service worker `skiday-v28`) takes over.
2. Go to the mountain on the map, tap **3D**, look around, then tap **Save** and wait for
   "Saved for offline".
3. Turn on Airplane mode (and turn Wi-Fi off too).
4. Swipe the app away completely, then open it again from the home screen.
5. Tap **3D**. Terrain, snow and trees should all show within about 3 km of where you saved.
   Further out the map is blank, which is expected.

**On a computer (automated):** needs Node 18 or newer.

```bash
npm i --no-save playwright
npx playwright install chromium
node tools/offline-test.mjs          # uses the real tile servers
node tools/offline-test.mjs --stub   # stand-in imagery, only needs npm + the AWS elevation tiles
```

It serves the folder locally, opens 3D online, taps Save, cuts the network, reloads, opens
3D again, and fails unless the page, the terrain, the imagery and the trees all load from the
cache. Screenshots go to `_shots/` (`before.png`, `after.png`, `offline.png`). Options:
`--lng`, `--lat`, `--zoom` (default is Niseko at zoom 14.6), `--chromium <path>`.

Unit tests for the maths:

```bash
node --test tests/winter3d.test.mjs
```

### Known limits

- The forest/snow colour rules were tested on stand-in imagery, not on real Esri photos. If
  forests come out too white or open slopes get trees, adjust `forestLum` (see Tuning).
- MapLibre and the first view of an area need a connection. After that it works offline, but
  only for areas you've looked at or saved.
- The snow colouring runs on the main thread (about 65,000 pixels per tile). Moving it to a
  Web Worker would make panning smoother on older phones.

## Trust the numbers, battery & recording (`skistats.js`)

A set of features so the day you record is the day you actually skied, and so a long day on the
hill doesn't die with the battery. The maths lives in `skistats.js` as pure functions (no DOM, no
browser) so it's unit-tested and ports to Swift line by line; `index.html` wires it to the UI.

- **Trusted max speed.** A single GPS glitch used to be able to crown a bogus top speed. The
  filter (`createSpeedFilter`) throws out low-accuracy fixes, caps physically impossible
  acceleration, and only promotes a new max once it has seen that speed *held* for a couple of
  seconds. A small dot next to **Max** shows how trustworthy the current signal is
  (strong / fair / weak).
- **Pocket screen.** Tap **◐ Pocket** for a near-black full-screen readout. It keeps the page in
  the foreground (so iOS doesn't suspend the GPS watch the way a locked screen does) while
  dimming almost everything to save battery and stop pocket-taps. Tap anywhere to wake.
- **Battery saver** (in **Settings**). Lengthens the GPS polling interval — high accuracy stays
  on, you just accept slightly staler fixes — so a full day keeps recording.
- **Drive-away detection** (`createDriveWatch`). When you've clearly left the slopes (sustained
  road speed, or 2.5 km from where you started), SkiDay offers to end and save the day instead of
  quietly logging motorway speed. Toggle in Settings.
- **Time breakdown** (`timeBreakdown`). The day report shows a bar splitting your time into
  skiing / on lifts / resting, from the same segmentation the replay uses.
- **Tap a run to watch it.** Each run in the report has a ▶ button that jumps straight into the
  replay at that run.
- **Settings store.** Units (km/mph), battery saver and drive-detect persist in
  `localStorage["skiday.settings"]` so they survive a reload and an offline relaunch.
- **Crash-safe recovery.** The in-progress day is autosaved; if the tab dies or the battery goes
  flat, SkiDay offers to recover it on next launch, now with what's in it and how long ago.
- **Persistent storage.** On first run SkiDay asks the browser to mark its storage persistent so
  saved days aren't evicted under storage pressure (best-effort; a decline changes nothing).

Run the tests with `node --test tests/skistats.test.mjs`.

## The ski map: real runs & lifts (`skimap.js`)

The old map draped OpenSnowMap's raster piste tiles over the base map. Those are fuzzy at any zoom,
can't be coloured or matched to your tracks, and bake the lift markers into a PNG. SkiDay now pulls
the real geometry and draws it itself.

- **Where the data comes from.** `skimap.js` builds an [Overpass](https://overpass-api.de) query for
  the current view and fetches the downhill pistes (`piste:type=downhill`) and lifts (`aerialway=*`)
  straight from OpenStreetMap. The parsed result is cached in memory and in
  `localStorage["skiday.skimap"]` (a handful of mountains), so once you've loaded an area it draws
  offline — the same "load online once" deal as the rest of the app.
- **Runs, coloured by difficulty.** Each piste is a vector line coloured green / blue / red / black
  (expert gets a pale outline so near-black reads on a dark map), with a soft glow underneath and the
  run's name on tap. No raster tiles.
- **Lifts drawn in code, not a PNG.** Passenger lifts are a thin dashed line with pylon dots and ring
  stations, all Leaflet vectors (`circleMarker`) — the same "draw it on the device" approach as the
  ~15k trees, so there's no image asset to look blurry. The 3D map gets the same data as MapLibre
  line layers on top of the terrain; the old raster piste layer is dropped to zero opacity.
- **Name your runs (replay).** When piste data is loaded, the replay matches each ski segment's GPS
  track to the nearest piste it *follows* (not merely crosses) and shows the run's name and difficulty
  next to "Run N". Matching is coverage-based with a distance tie-break, so a lift crossing a run
  doesn't get mislabelled.
- **Explored.** The **Explored** layer dims the runs you haven't skied (matched against every saved
  day) and shows how many of the mountain's named runs you've ticked off.
- **One Layers sheet.** Lifts & runs, Explored, Terrain and Heatmap moved out of a row of mystery
  icons into a single **Layers** button that opens a bottom sheet with labelled toggles.

The fetch/parse/match/score maths is pure (no DOM) in `skimap.js` as `window.SkiMap`, so it's
unit-tested and ports to Swift; `index.html` wires it to Leaflet and MapLibre.
`NATIVE PORT:` the Swift side swaps Overpass fetch + MapKit overlays for the Leaflet drawing, reusing
the same parse and match logic. Run the tests with `node --test tests/skimap.test.mjs`.

## Moving to Xcode / Swift later

The repo is a web app today, with no Swift in it yet. `winter3d.js` is split so a native port
only has to rewrite the drawing part:

- **Part 1, pure logic** (`SkiWinter3D.pure`): tile maths, Terrarium decoding, the pixel
  classifier, the snow blend and tree placement. These are plain loops over numbers and RGBA
  bytes, so they translate line by line into Swift. The unit tests show the inputs and
  outputs each function must reproduce.
- **Part 2, MapLibre glue**: the `skisnow://` protocol, the style, the WebGL tree layer and
  the offline pack. Lines marked `NATIVE PORT:` say what each part would become.

Two ways in, from least to most work:

1. **Wrap the web app in `WKWebView`.** Fastest. Everything here keeps working, and you add
   native features around it. Bundle the files in the app, or set up App-Bound Domains so
   the service worker runs inside the web view.
2. **Go fully native.** Rebuild the 3D view with SceneKit, RealityKit or Metal: a terrain
   mesh from the Terrarium tiles, the snow texture from the Part 1 functions, and one
   instanced tree mesh. MapLibre Native for iOS is another option. Check its current 3D
   terrain support before relying on it.

Native features worth leaving room for: background GPS (Core Location), the barometric
altimeter (`CMAltimeter`) for more accurate vertical, HealthKit workouts, a Live Activity on
the lock screen, and an Apple Watch app.
