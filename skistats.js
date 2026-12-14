/* SkiDay — trustworthy numbers (pure, portable maths).
 *
 * Plain script, no build step. In the browser it sets window.SkiStats; in Node it is
 * module.exports, so the maths below can be unit-tested (see tests/skistats.test.mjs).
 *
 * This file is deliberately all PURE LOGIC — no DOM, no geolocation, no timers. Every
 * function takes numbers (or plain arrays of them) and returns numbers. index.html feeds it
 * live GPS fixes; the tests feed it canned sequences. The two most-complained-about numbers in
 * every ski app are a silly top speed off a chairlift and a day ruined by the drive home, so
 * both live here where they can be tested in isolation.
 *
 * NATIVE PORT (Swift / Xcode): translate these line-for-line. They are just arithmetic on the
 * (speed, accuracy, timestamp) stream Core Location already gives you — no platform calls.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------------------------------------
  // Config. All tunables live here so index.html and the tests share one source of truth.
  // ------------------------------------------------------------------------------------------
  var config = {
    // ---- #31 trustworthy max speed ----
    accMax: 25,          // m. A fix worse than this horizontal accuracy never feeds max speed.
    accelMax: 7.0,       // m/s^2. A skier can't gain speed faster than this between fixes; a
                         // jump from 3 m/s (slow chairlift unload) to 36 m/s in one 1 s fix is
                         // ~33 m/s^2, so it's clamped. 7 ≈ 0.7 g, generous for a real tuck.
    holdMs: 2500,        // ms. A speed only becomes a NEW max once it's been held this long...
    holdFloorFrac: 0.90, // ...meaning you stayed at or above this fraction of it for holdMs.
    maxJumpMs: 3.0,      // m/s. Also clamp a single fix-to-fix speed *rise* below the accel cap
                         // on short gaps, so one GPS flicker can't set a record on its own.

    // ---- #38 drive-away detection ----
    driveSpeedMs: 13.0,  // m/s (~47 km/h). Sustained speed above this is road driving, not a run.
    driveHoldMs: 90000,  // ms. ...and it has to hold for this long (90 s) before we ask, so a
                         // fast gondola or a long schuss doesn't trip it.
    driveAwayM: 2500     // m. Or: you've moved this far from where the day's runs were centred.
  };

  // ------------------------------------------------------------------------------------------
  // #31 — Trustworthy speed.
  //
  // A stateful filter you push each fix into. It does three things the raw GPS speed doesn't:
  //   1. throws away a fix whose accuracy is too poor to trust for speed,
  //   2. caps the fix-to-fix acceleration, so a single flier can't spike the reading,
  //   3. only promotes a value to "max speed" once it has been *held* for holdMs — the floor
  //      you stayed above for the whole window, not an instantaneous peak.
  // It also reports a 0..1 confidence from the recent accuracy, for the little GPS dot the UI
  // shows next to the max-speed number.
  //
  // createSpeedFilter() -> { update(speedMs, accuracyM, tMs) -> result, max, reset() }
  //   result = { speed, trusted, max, confidence, isNewMax }
  //     speed      accel-capped instantaneous speed in m/s (for feeding distance/avg, not display)
  //     trusted    was this fix accurate enough to count at all?
  //     max        confirmed (held) max speed so far, m/s
  //     confidence 0..1 — 1 = pinpoint fix, 0 = junk
  //     isNewMax   true on the fix where max just increased, so the UI can pop
  // ------------------------------------------------------------------------------------------
  function createSpeedFilter(opts) {
    var cfg = merge(config, opts);
    var prevSpeed = null, prevT = null, max = 0, win = [];   // win: [{t, v}] within holdMs

    function confidenceFor(accM) {
      if (accM == null || isNaN(accM)) return 0.4;
      if (accM <= 8) return 1;
      if (accM >= cfg.accMax * 2) return 0;
      return Math.max(0, Math.min(1, 1 - (accM - 8) / (cfg.accMax * 2 - 8)));
    }

    function update(speedMs, accM, tMs) {
      if (speedMs == null || isNaN(speedMs) || speedMs < 0) speedMs = 0;
      var conf = confidenceFor(accM);
      var trusted = (accM == null) || accM <= cfg.accMax;
      var dt = (prevT != null && tMs != null) ? (tMs - prevT) / 1000 : null;

      // (2) acceleration cap — clamp how far the speed may move since the last fix.
      var capped = speedMs;
      if (prevSpeed != null && dt != null && dt > 0) {
        var maxRise = Math.min(cfg.accelMax * dt, cfg.maxJumpMs + cfg.accelMax * dt);
        if (capped > prevSpeed + maxRise) capped = prevSpeed + maxRise;
        // (falls are not capped: you really can stop fast against a lift queue / crash)
      }
      prevSpeed = capped; prevT = tMs;

      var isNewMax = false;
      if (trusted && tMs != null) {
        // (3) sustained-hold max: the "held" speed is the floor of the trailing holdMs window.
        // We keep one sample just *older* than the window edge as a boundary, so the window
        // genuinely spans holdMs before we trust it — a single fast fix can never fill it.
        win.push({ t: tMs, v: capped });
        var cutoff = tMs - cfg.holdMs;
        while (win.length >= 2 && win[1].t <= cutoff) win.shift();   // keep one boundary sample
        if (win[0].t <= cutoff) {                                    // window covers a full hold
          var floor = Infinity;
          for (var i = 0; i < win.length; i++) if (win[i].v < floor) floor = win[i].v;
          var held = floor * cfg.holdFloorFrac;   // allow a little dip within the hold window
          if (held > max) { max = held; isNewMax = true; }
        }
      }
      return { speed: capped, trusted: trusted, max: max, confidence: conf, isNewMax: isNewMax };
    }
    function reset() { prevSpeed = null; prevT = null; max = 0; win = []; }
    return { update: update, reset: reset, get max() { return max; } };
  }

  // Confidence 0..1 -> one of three words the UI shows next to the GPS dot.
  function confidenceLabel(c) { return c >= 0.66 ? "strong" : c >= 0.33 ? "fair" : "weak"; }

  // ------------------------------------------------------------------------------------------
  // #38 — Drive-away detection.
  //
  // Push each fix; it returns true once the stream has looked like a car for driveHoldMs, OR
  // once you've moved driveAwayM from the day's centre. index.html then *asks* (never auto-ends,
  // because a gondola into town looks like driving), and trims the trailing drive on the user's OK.
  //
  // createDriveWatch(centreLat, centreLng) -> { update(speedMs, tMs, lat, lng) -> bool, reset() }
  // ------------------------------------------------------------------------------------------
  function createDriveWatch(centreLat, centreLng, opts) {
    var cfg = merge(config, opts);
    var fastSince = null, tripped = false;
    function update(speedMs, tMs, lat, lng) {
      if (tripped) return true;
      if (speedMs != null && speedMs >= cfg.driveSpeedMs) { if (fastSince == null) fastSince = tMs; }
      else fastSince = null;
      if (fastSince != null && tMs != null && tMs - fastSince >= cfg.driveHoldMs) { tripped = true; return true; }
      if (centreLat != null && lat != null) {
        var d = haversine(centreLat, centreLng, lat, lng);
        if (d >= cfg.driveAwayM && speedMs != null && speedMs >= cfg.driveSpeedMs * 0.5) { tripped = true; return true; }
      }
      return false;
    }
    function reset() { fastSince = null; tripped = false; }
    return { update: update, reset: reset };
  }

  // ------------------------------------------------------------------------------------------
  // #33 — Day time breakdown. Pure sum over the ski/lift/rest segments index.html already
  // builds (segmentDay), so the report can show "3h 02m on snow · 1h 14m on lifts · 22m resting".
  // ------------------------------------------------------------------------------------------
  function timeBreakdown(segs) {
    var out = { ski: 0, lift: 0, rest: 0, total: 0, skiDist: 0, liftDist: 0 };
    (segs || []).forEach(function (s) {
      var d = Math.max(0, s.durMs || 0);
      if (s.type === "ski") { out.ski += d; out.skiDist += s.dist || 0; }
      else if (s.type === "lift") { out.lift += d; out.liftDist += s.dist || 0; }
      else out.rest += d;
      out.total += d;
    });
    return out;
  }

  // haversine in metres (shared so the drive-away test needs no browser Leaflet)
  function haversine(la1, lo1, la2, lo2) {
    var R = 6371000, toR = Math.PI / 180;
    var dLat = (la2 - la1) * toR, dLng = (lo2 - lo1) * toR, a1 = la1 * toR, a2 = la2 * toR;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a1) * Math.cos(a2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function merge(base, opts) { var o = {}, k; for (k in base) o[k] = base[k]; if (opts) for (k in opts) o[k] = opts[k]; return o; }

  var api = {
    config: config,
    createSpeedFilter: createSpeedFilter,
    confidenceLabel: confidenceLabel,
    createDriveWatch: createDriveWatch,
    timeBreakdown: timeBreakdown,
    haversine: haversine
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SkiStats = api;
})(typeof window !== "undefined" ? window : globalThis);
