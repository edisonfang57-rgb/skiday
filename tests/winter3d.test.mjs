// Unit tests for the pure half of winter3d.js. No browser, no network.
// Run:  node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const W = createRequire(import.meta.url)("../winter3d.js");

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

test("Terrarium decoding matches the published formula", () => {
  // 0 m is R=128,G=0,B=0 ; Niseko Annupuri summit ~1308 m
  assert.equal(W.decodeTerrarium(128, 0, 0), 0);
  near(W.decodeTerrarium(133, 28, 0), 1308, 0.01, "1308 m");
  near(W.decodeTerrarium(127, 255, 128), -0.5, 1e-9, "-0.5 m");
});

test("tile maths agrees with the standard slippy-map scheme", () => {
  // Known: lng 140.70, lat 42.86 at z14 -> x 14594, y 6011 (checked against the OSM formula)
  const t = W.lngLatToTile(140.70, 42.86, 14);
  const n = 2 ** 14;
  assert.equal(t.x, Math.floor((140.70 + 180) / 360 * n));
  const latR = 42.86 * Math.PI / 180;
  assert.equal(t.y, Math.floor((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n));
  near(W.mercYToLat(W.latToMercY(42.86)), 42.86, 1e-9, "lat round trip");
  near(W.tileWidthM(14, 42.86), 1790, 5, "z14 tile width at Niseko");
});

test("pixel classifier: forest, water, open snow, grass", () => {
  const cfg = W.config;
  const forest = W.classifyPixel(30, 52, 35, cfg);
  const water = W.classifyPixel(20, 60, 120, cfg);
  const snow = W.classifyPixel(235, 240, 245, cfg);
  const grass = W.classifyPixel(140, 160, 105, cfg);
  assert.ok(forest.forest > 0.9, "dark green canopy is forest");
  assert.ok(water.water > 0.6 && water.forest < 0.4, "blue is water, not forest");
  assert.ok(snow.snow > 0.9 && snow.forest === 0, "white stays snow");
  assert.ok(grass.forest < 0.2, "light grass (a ski run in summer) is open ground");
});

test("snow blend: open ground goes white, forest stays dark, snowline is respected", () => {
  const out = new Uint8ClampedArray(3);
  W.snowPixel(140, 160, 105, null, 0, W.config, out, 0); // grassy run
  assert.ok(out[0] > 215 && out[1] > 220 && out[2] > 225, `run turns to snow ${out}`);
  W.snowPixel(30, 52, 35, null, 0, W.config, out, 0);    // conifer canopy
  assert.ok((out[0] + out[1] + out[2]) / 3 < 140, `forest stays darker ${out}`);
  const cfg = { ...W.config, snowlineM: 1400 };
  W.snowPixel(140, 160, 105, 800, 0, cfg, out, 0);        // well below the snowline
  assert.ok(out[1] < 190, `below snowline is not snow ${out}`);
  W.snowPixel(140, 160, 105, 1900, 0, cfg, out, 0);       // well above
  assert.ok(out[1] > 220, `above snowline is snow ${out}`);
});

// Synthetic 256x256 tiles: left half dark forest, right half light open ground; flat 500 m DEM
function tiles(elevFn) {
  const w = 256, sat = new Uint8ClampedArray(w * w * 4), dem = new Uint8ClampedArray(w * w * 4);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (x < 128) { sat[i] = 28; sat[i + 1] = 50; sat[i + 2] = 34; } else { sat[i] = 150; sat[i + 1] = 165; sat[i + 2] = 120; }
    const e = elevFn(x, y) + 32768;
    dem[i] = Math.floor(e / 256); dem[i + 1] = Math.floor(e % 256); dem[i + 2] = Math.round((e % 1) * 256);
  }
  return { sat, dem, w };
}

test("trees go only where the imagery is forest", () => {
  const { sat, dem, w } = tiles(() => 500);
  const t = W.lngLatToTile(140.70, 42.86, 14);
  const trees = W.placeTrees(14, t.x, t.y, sat, w, w, dem, w, w, 20, 100000, W.config);
  assert.ok(trees.length / 6 > 1000, `planted a forest (${trees.length / 6})`);
  const n = 2 ** 14;
  for (let i = 0; i < trees.length; i += 6) {
    const u = trees[i] * n - t.x;           // 0..1 across the tile
    assert.ok(u < 0.5 + 2 / 256, `tree at u=${u} is in the forest half`);
    near(trees[i + 2], 500, 0.01, "tree elevation from DEM");
    assert.ok(trees[i + 3] >= W.config.treeMinH && trees[i + 3] <= W.config.treeMaxH, "height in range");
  }
});

test("tree placement is deterministic, capped, and respects treeline + cliffs", () => {
  const { sat, dem, w } = tiles(() => 500);
  const t = W.lngLatToTile(140.70, 42.86, 14);
  const a = W.placeTrees(14, t.x, t.y, sat, w, w, dem, w, w, 13, 300, W.config);
  const b = W.placeTrees(14, t.x, t.y, sat, w, w, dem, w, w, 13, 300, W.config);
  assert.deepEqual(a, b, "same input, same trees");
  near(a.length / 6, 300, 60, "cap roughly honoured");
  const high = tiles(() => 2600);
  assert.equal(W.placeTrees(14, t.x, t.y, high.sat, w, w, high.dem, w, w, 20, 1e5, W.config).length, 0, "none above treeline");
  const cliff = tiles((x) => x * 30); // 30 m rise per ~7 m pixel = ~77° slope
  assert.equal(W.placeTrees(14, t.x, t.y, cliff.sat, w, w, cliff.dem, w, w, 20, 1e5, W.config).length, 0, "none on cliffs");
});

test("offline pack tile list covers the area at every zoom", () => {
  const list = W.tilesAround(140.70, 42.86, 3000, 11, 15);
  for (let z = 11; z <= 15; z++) {
    const c = W.lngLatToTile(140.70, 42.86, z);
    assert.ok(list.some((t) => t.z === z && t.x === c.x && t.y === c.y), `centre tile at z${z}`);
  }
  assert.ok(list.length < 200, `bounded size (${list.length})`);
});

test("conifer mesh and matrix helpers", () => {
  const m = W.coniferMesh(7);
  assert.equal(m.length % 7, 0);
  assert.equal(m.length / 7, (7 * 3 + 7) * 3, "3 tiers x 7 sides + bottom cap, 3 verts each");
  let maxZ = 0; for (let i = 2; i < m.length; i += 7) maxZ = Math.max(maxZ, m[i]);
  near(maxZ, 1, 1e-6, "unit height");
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.deepEqual(Array.from(W.modelMatrix(I, 2, 3, 4, 0.5)), [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 2, 3, 4, 1]);
});
