// Tests for the vector ski-map maths (skimap.js). Pure functions, no browser.
// Run: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const SkiMap = require("../skimap.js");

test("difficulty maps to the four legend colours", () => {
  assert.equal(SkiMap.difficultyColor("novice"), "#2bb24c");
  assert.equal(SkiMap.difficultyColor("easy"), "#2bb24c");
  assert.equal(SkiMap.difficultyColor("intermediate"), "#2f7bff");
  assert.equal(SkiMap.difficultyColor("advanced"), "#e23b3b");
  assert.equal(SkiMap.difficultyInfo("expert").key, "black");
  assert.equal(SkiMap.difficultyInfo("freeride").key, "black");
  // unknown / missing falls back to grey, never throws
  assert.equal(SkiMap.difficultyInfo("").key, "unknown");
  assert.equal(SkiMap.difficultyInfo(undefined).key, "unknown");
});

test("difficulty rank orders easy under hard", () => {
  assert.ok(SkiMap.difficultyRank("novice") < SkiMap.difficultyRank("intermediate"));
  assert.ok(SkiMap.difficultyRank("intermediate") < SkiMap.difficultyRank("advanced"));
  assert.ok(SkiMap.difficultyRank("advanced") < SkiMap.difficultyRank("expert"));
});

test("overpass query contains both piste and aerialway, with a padded bbox", () => {
  const q = SkiMap.overpassQuery([42.86, 140.66, 42.90, 140.70], 0.01);
  assert.match(q, /piste:type"="downhill"/);
  assert.match(q, /aerialway/);
  assert.match(q, /out geom/);
  // padded: south should be below the input south
  assert.match(q, /42\.85/);
});

test("bboxKey rounds so small pans reuse the cache", () => {
  const a = SkiMap.bboxKey([42.861, 140.661, 42.902, 140.703]);
  const b = SkiMap.bboxKey([42.863, 140.659, 42.899, 140.701]);
  assert.equal(a, b); // both round to 2 dp
});

test("parse pulls pistes and lifts out of an Overpass response", () => {
  const json = {
    elements: [
      { type: "way", id: 1, tags: { "piste:type": "downhill", "piste:difficulty": "intermediate", "piste:name": "Ace Family" },
        geometry: [{ lat: 42.86, lon: 140.66 }, { lat: 42.861, lon: 140.661 }, { lat: 42.862, lon: 140.662 }] },
      { type: "way", id: 2, tags: { aerialway: "gondola", name: "Ace #1" },
        geometry: [{ lat: 42.86, lon: 140.66 }, { lat: 42.87, lon: 140.67 }] },
      { type: "way", id: 3, tags: { highway: "path" }, geometry: [{ lat: 42.86, lon: 140.66 }, { lat: 42.861, lon: 140.661 }] },
      { type: "node", id: 4, lat: 42.86, lon: 140.66 }, // ignored
      { type: "way", id: 5, tags: { "piste:type": "downhill" }, geometry: [{ lat: 42.86, lon: 140.66 }] } // too short
    ]
  };
  const d = SkiMap.parse(json);
  assert.equal(d.pistes.length, 1);
  assert.equal(d.pistes[0].name, "Ace Family");
  assert.equal(d.pistes[0].diffKey, "blue");
  assert.equal(d.pistes[0].coords.length, 3);
  assert.deepEqual(d.pistes[0].coords[0], [42.86, 140.66]); // [lat,lng] order
  assert.equal(d.lifts.length, 1);
  assert.equal(d.lifts[0].label, "Gondola");
  assert.equal(d.lifts[0].passenger, true);
});

test("parse is robust to empty / malformed input", () => {
  assert.deepEqual(SkiMap.parse(null), { pistes: [], lifts: [] });
  assert.deepEqual(SkiMap.parse({}), { pistes: [], lifts: [] });
  assert.deepEqual(SkiMap.parse({ elements: [{ type: "way", id: 9 }] }), { pistes: [], lifts: [] });
});

test("pointToPolyline measures metres to the nearest segment", () => {
  // a ~111m north offset from a point on an E–W line should read ~111m
  const line = [[42.86, 140.66], [42.86, 140.67]];
  const d = SkiMap.pointToPolyline([42.861, 140.665], line);
  assert.ok(d > 100 && d < 125, "got " + d);
  // a point on the line reads ~0
  assert.ok(SkiMap.pointToPolyline([42.86, 140.665], line) < 1);
});

test("matchRunToPiste names the run it actually follows, not one it crosses", () => {
  // Build a run that follows piste A down a diagonal.
  const A = []; for (let i = 0; i <= 20; i++) A.push([42.86 + i * 0.0005, 140.66 + i * 0.0005]);
  const B = [[42.86, 140.68], [42.87, 140.68]]; // a far-away run
  const pistes = [
    { id: 10, name: "Ace Family", difficulty: "intermediate", diffKey: "blue", color: "#2f7bff", coords: A },
    { id: 11, name: "Super Run", difficulty: "advanced", diffKey: "red", color: "#e23b3b", coords: B }
  ];
  // The skied track hugs A (a few metres of drift).
  const run = []; for (let i = 0; i <= 20; i++) run.push([42.86 + i * 0.0005 + 0.00008, 140.66 + i * 0.0005]);
  const m = SkiMap.matchRunToPiste(run, pistes, { tol: 35 });
  assert.ok(m, "should match");
  assert.equal(m.name, "Ace Family");
  assert.equal(m.diffKey, "blue");
  assert.ok(m.coverage >= 0.9);
});

test("matchRunToPiste returns null when the run follows no piste", () => {
  const A = [[42.86, 140.66], [42.861, 140.661]];
  const pistes = [{ id: 10, name: "Ace", difficulty: "easy", diffKey: "green", color: "#2bb24c", coords: A }];
  const run = [[42.90, 140.70], [42.901, 140.701], [42.902, 140.702]]; // nowhere near
  assert.equal(SkiMap.matchRunToPiste(run, pistes, { tol: 35 }), null);
});

test("exploredStats counts skied pistes and a percentage", () => {
  const A = []; for (let i = 0; i <= 20; i++) A.push([42.86 + i * 0.0005, 140.66 + i * 0.0005]);
  const B = []; for (let i = 0; i <= 20; i++) B.push([42.90 + i * 0.0005, 140.70 + i * 0.0005]);
  const pistes = [
    { id: 1, name: "A", coords: A },
    { id: 2, name: "B", coords: B }
  ];
  const tracks = [A.map(p => [p[0] + 0.00005, p[1]])]; // skied A only
  const st = SkiMap.exploredStats(pistes, tracks, { tol: 35 });
  assert.equal(st.nSkied, 1);
  assert.equal(st.total, 2);
  assert.equal(st.pct, 50);
  assert.ok(st.skied[1] && !st.skied[2]);
});

test("toGeoJSON emits [lng,lat] LineStrings tagged by kind", () => {
  const data = {
    pistes: [{ kind: "piste", diffKey: "blue", color: "#2f7bff", name: "Ace", coords: [[42.86, 140.66], [42.861, 140.661]] }],
    lifts: [{ kind: "lift", type: "gondola", name: "G1", coords: [[42.86, 140.66], [42.87, 140.67]] }]
  };
  const gj = SkiMap.toGeoJSON(data);
  assert.equal(gj.type, "FeatureCollection");
  assert.equal(gj.features.length, 2);
  assert.deepEqual(gj.features[0].geometry.coordinates[0], [140.66, 42.86]); // lng,lat
  assert.equal(gj.features[0].properties.kind, "piste");
  assert.equal(gj.features[1].properties.kind, "lift");
});
