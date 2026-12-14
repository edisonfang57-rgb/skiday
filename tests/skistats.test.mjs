// Unit tests for skistats.js — the trustworthy-numbers maths. No browser, no network.
// Run:  node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const S = createRequire(import.meta.url)("../skistats.js");

// Feed a filter a run of (speedMs, accuracyM) fixes 1 s apart, return the last result.
function runFixes(filter, fixes, t0 = 1000, stepMs = 1000) {
  let r, t = t0;
  for (const [v, acc] of fixes) { r = filter.update(v, acc ?? 6, t); t += stepMs; }
  return r;
}

test("#31 a lone GPS spike off a chairlift never sets a max", () => {
  const f = S.createSpeedFilter();
  // Sitting on a slow lift at ~3 m/s, then one 36 m/s flier, then back to 3.
  const fixes = [];
  for (let i = 0; i < 6; i++) fixes.push([3, 6]);
  fixes.push([36, 6]);            // the flier
  for (let i = 0; i < 6; i++) fixes.push([3, 6]);
  const r = runFixes(f, fixes);
  // Acceleration-capped and never held, so the record stays near the real ~3 m/s, not 36.
  assert.ok(r.max < 8, `spike rejected, max=${r.max.toFixed(1)} m/s`);
});

test("#31 a genuinely sustained descent is credited as a max", () => {
  const f = S.createSpeedFilter();
  // Ramp up to ~20 m/s and hold it for 6 s — a real tuck.
  const fixes = [[4, 6], [9, 6], [14, 6], [19, 6], [20, 6], [20, 6], [20, 6], [20, 6], [20, 6]];
  const r = runFixes(f, fixes);
  assert.ok(r.max >= 16 && r.max <= 20, `sustained 20 m/s credited, max=${r.max.toFixed(1)}`);
});

test("#31 a brief peak that is not held does not fully count", () => {
  const f = S.createSpeedFilter();
  // One fast second inside an otherwise ~10 m/s cruise: reaches 18 for a single fix only.
  const fixes = [[10, 6], [10, 6], [10, 6], [14, 6], [18, 6], [12, 6], [10, 6], [10, 6]];
  const r = runFixes(f, fixes);
  // The held floor over any 2.5 s window never reaches 18, so the record sits well below it.
  assert.ok(r.max < 16, `unheld peak capped, max=${r.max.toFixed(1)}`);
});

test("#31 a low-accuracy fix is not trusted for speed", () => {
  const f = S.createSpeedFilter();
  const r = f.update(25, 120, 1000);   // 120 m accuracy = junk
  assert.equal(r.trusted, false);
  assert.ok(r.confidence < 0.2, `junk fix low confidence, ${r.confidence}`);
  assert.equal(r.max, 0, "junk never sets a max");
});

test("#31 confidence tracks accuracy, and labels read right", () => {
  const f = S.createSpeedFilter();
  assert.equal(f.update(5, 5, 1000).confidence, 1);
  assert.ok(f.update(5, 25, 2000).confidence < 0.7);
  assert.equal(S.confidenceLabel(0.9), "strong");
  assert.equal(S.confidenceLabel(0.5), "fair");
  assert.equal(S.confidenceLabel(0.1), "weak");
});

test("#38 sustained road speed trips the drive-away watch", () => {
  const w = S.createDriveWatch(42.86, 140.70);
  let tripped = false, t = 0;
  // 2 minutes at ~20 m/s on a road near the resort.
  for (let i = 0; i < 120; i++) { tripped = w.update(20, t, 42.80, 140.60); t += 1000; }
  assert.ok(tripped, "driving for 2 min trips it");
});

test("#38 a fast gondola or short schuss does not trip it", () => {
  const w = S.createDriveWatch(42.86, 140.70);
  let tripped = false, t = 0;
  // 30 s of fast movement, then slow again — not long enough, and still on the hill.
  for (let i = 0; i < 30; i++) { tripped = w.update(16, t, 42.86, 140.70); t += 1000; }
  for (let i = 0; i < 10; i++) { tripped = w.update(2, t, 42.86, 140.70); t += 1000; }
  assert.equal(tripped, false, "a brief fast stretch is left alone");
});

test("#38 moving far from the day's centre trips it even below full road speed", () => {
  const w = S.createDriveWatch(42.86, 140.70);
  // ~8 km away (well past driveAwayM) and moving: clearly left the mountain.
  const tripped = w.update(10, 5000, 42.86, 140.80);
  assert.ok(tripped, "left the resort area");
});

test("#33 time breakdown sums segments by type", () => {
  const segs = [
    { type: "ski", durMs: 120000, dist: 1500 },
    { type: "lift", durMs: 300000, dist: 2000 },
    { type: "rest", durMs: 60000 },
    { type: "ski", durMs: 90000, dist: 1100 }
  ];
  const b = S.timeBreakdown(segs);
  assert.equal(b.ski, 210000);
  assert.equal(b.lift, 300000);
  assert.equal(b.rest, 60000);
  assert.equal(b.total, 570000);
  assert.equal(b.skiDist, 2600);
  assert.equal(b.liftDist, 2000);
});
