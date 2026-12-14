/* SkiDay vector ski map — pistes & lifts as real geometry, not raster tiles.
 *
 * The old map draped OpenSnowMap's raster piste tiles over everything, so runs were fuzzy and
 * lift markers were baked-in PNGs. This module instead pulls the actual OSM ski geometry for an
 * area (downhill pistes + aerialway lifts) and hands back clean coordinate lists the app draws
 * itself — crisp coloured lines in 2D (Leaflet) and 3D (MapLibre), and lift pylons/stations drawn
 * procedurally in code, the same approach as the on-device trees. No image assets anywhere.
 *
 * Everything here is pure: Overpass query building, response parsing, difficulty→colour, and the
 * run→piste matching that turns "Run 7" into "Run 7: Hirafu Ace". No DOM, no network, no Leaflet.
 * The app does the fetching and drawing; the maths is unit-tested and ports straight to Swift.
 *
 * NATIVE PORT: in Swift this becomes a plain struct + functions. Overpass stays an HTTP GET; the
 * parse/match/colour logic is value-in value-out. MapKit/SceneKit draw the lines and pylons.
 */
(function (root) {
  "use strict";

  // ---- difficulty -------------------------------------------------------------------------
  // OSM piste:difficulty is a small controlled vocabulary. Collapse it to the four colours a
  // skier actually reads (green/blue/red/black), with a grey fallback for unmarked runs. Colours
  // match the in-app legend. Expert gets a pale outline so near-black reads on a dark map.
  var DIFF = {
    novice:      { key: "green",  color: "#2bb24c" },
    easy:        { key: "green",  color: "#2bb24c" },
    intermediate:{ key: "blue",   color: "#2f7bff" },
    advanced:    { key: "red",    color: "#e23b3b" },
    expert:      { key: "black",  color: "#111319", outline: "#9aa7bd" },
    freeride:    { key: "black",  color: "#111319", outline: "#9aa7bd" },
    extreme:     { key: "black",  color: "#111319", outline: "#9aa7bd" }
  };
  var DIFF_UNKNOWN = { key: "unknown", color: "#8ea3c4" };
  var LIFT_COLOR = "#8a63d2";

  function difficultyInfo(d) { return (d && DIFF[d]) ? DIFF[d] : DIFF_UNKNOWN; }
  function difficultyColor(d) { return difficultyInfo(d).color; }
  // Sort key so easy runs draw under hard ones and the hard colours win where lines overlap.
  var DIFF_ORDER = { green: 0, blue: 1, unknown: 2, red: 3, black: 4 };
  function difficultyRank(d) { return DIFF_ORDER[difficultyInfo(d).key] || 0; }

  // Lift type → a short human label. OSM aerialway has ~a dozen values; we keep the common ones.
  var LIFT_LABEL = {
    gondola: "Gondola", cable_car: "Cable car", chair_lift: "Chairlift",
    mixed_lift: "Lift", drag_lift: "Drag lift", "t-bar": "T-bar", "j-bar": "J-bar",
    platter: "Platter", rope_tow: "Rope tow", magic_carpet: "Carpet", zip_line: "Zip line",
    goods: "Goods lift"
  };
  function liftLabel(t) { return LIFT_LABEL[t] || "Lift"; }
  // Lifts that carry skiers uphill (vs service/goods) — used to keep the map uncluttered.
  function isPassengerLift(t) { return t !== "goods" && t !== "zip_line"; }

  // ---- Overpass query ---------------------------------------------------------------------
  // One GET per area. `out geom;` inlines each way's coordinates so we never resolve node refs.
  // bbox = [south, west, north, east]. We pad a touch so runs near the edge aren't clipped.
  function overpassQuery(bbox, pad) {
    pad = (pad == null) ? 0.01 : pad;
    var s = bbox[0] - pad, w = bbox[1] - pad, n = bbox[2] + pad, e = bbox[3] + pad;
    var b = s + "," + w + "," + n + "," + e;
    return "[out:json][timeout:25];(" +
      'way["piste:type"="downhill"](' + b + ");" +
      'way["aerialway"](' + b + ");" +
      ");out geom tags;";
  }
  // A stable bbox string we can use as a cache key (rounded so tiny pans reuse the cache).
  function bboxKey(bbox, round) {
    round = round || 100; // 2 decimal places ≈ ~1km cells
    return bbox.map(function (v) { return Math.round(v * round) / round; }).join(",");
  }

  // ---- parse ------------------------------------------------------------------------------
  // Turn an Overpass JSON response into {pistes, lifts}. Each feature carries its coordinate list
  // as [[lat,lng],...] (the order the map libs want), its name, and classification. Robust to
  // missing geometry/tags so a partial response never throws.
  function parse(json) {
    var pistes = [], lifts = [];
    var els = (json && json.elements) || [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.type !== "way" || !el.geometry || el.geometry.length < 2) continue;
      var tags = el.tags || {};
      var coords = [];
      for (var j = 0; j < el.geometry.length; j++) {
        var g = el.geometry[j];
        if (g && typeof g.lat === "number" && typeof g.lon === "number") coords.push([g.lat, g.lon]);
      }
      if (coords.length < 2) continue;

      if (tags.aerialway) {
        lifts.push({
          id: el.id,
          kind: "lift",
          type: tags.aerialway,
          label: liftLabel(tags.aerialway),
          name: tags.name || "",
          passenger: isPassengerLift(tags.aerialway),
          coords: coords
        });
      } else if (tags["piste:type"] === "downhill") {
        var diff = tags["piste:difficulty"] || "";
        var info = difficultyInfo(diff);
        pistes.push({
          id: el.id,
          kind: "piste",
          name: tags["piste:name"] || tags.name || "",
          difficulty: diff,
          diffKey: info.key,
          color: info.color,
          outline: info.outline || null,
          oneway: tags["piste:oneway"] === "yes" || tags.oneway === "yes",
          coords: coords
        });
      }
    }
    // Draw easy → hard so the harder colour sits on top where lines share a corridor.
    pistes.sort(function (a, b) { return difficultyRank(a.difficulty) - difficultyRank(b.difficulty); });
    return { pistes: pistes, lifts: lifts };
  }

  // ---- geometry helpers -------------------------------------------------------------------
  var R = 6371000, toR = Math.PI / 180;
  function haversine(a, b) {
    var dLat = (b[0] - a[0]) * toR, dLng = (b[1] - a[1]) * toR,
        la1 = a[0] * toR, la2 = b[0] * toR;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  // Metres from point p to segment a–b, using a local equirectangular projection (fine at the
  // scale of a ski run). Returns the perpendicular distance, clamped to the segment ends.
  function pointToSegment(p, a, b) {
    var latR = p[0] * toR;
    var mPerDegLat = 111320, mPerDegLng = 111320 * Math.cos(latR);
    var px = (p[1] - a[1]) * mPerDegLng, py = (p[0] - a[0]) * mPerDegLat;
    var bx = (b[1] - a[1]) * mPerDegLng, by = (b[0] - a[0]) * mPerDegLat;
    var len2 = bx * bx + by * by;
    if (len2 < 1e-9) return Math.sqrt(px * px + py * py);
    var t = (px * bx + py * by) / len2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    var dx = px - t * bx, dy = py - t * by;
    return Math.sqrt(dx * dx + dy * dy);
  }
  // Nearest distance (m) from a point to a whole polyline.
  function pointToPolyline(p, line) {
    var best = Infinity;
    for (var i = 1; i < line.length; i++) {
      var d = pointToSegment(p, line[i - 1], line[i]);
      if (d < best) best = d;
      if (best === 0) break;
    }
    return best;
  }

  // ---- run → piste matching (#2) ----------------------------------------------------------
  // Given a skied run (a list of [lat,lng] points) and the area's pistes, find the piste the run
  // best follows. We sample the run's points, measure each to every piste, and score a piste by
  // how many of the run's points land within `tol` metres of it (coverage), tie-broken by mean
  // distance. A match needs decent coverage so a run that merely crosses a piste isn't claimed.
  // Returns { name, difficulty, diffKey, color, id, coverage, meanDist } or null.
  function matchRunToPiste(runPts, pistes, opts) {
    opts = opts || {};
    var tol = opts.tol || 35;            // metres: GPS drift + run width
    var minCoverage = opts.minCoverage || 0.55;
    var maxSamples = opts.maxSamples || 40;
    if (!runPts || runPts.length < 2 || !pistes || !pistes.length) return null;

    // Even sample so a long run doesn't cost more than a short one.
    var step = Math.max(1, Math.floor(runPts.length / maxSamples));
    var samples = [];
    for (var i = 0; i < runPts.length; i += step) samples.push(runPts[i]);
    if (samples.length < 2) return null;

    var best = null;
    for (var p = 0; p < pistes.length; p++) {
      var line = pistes[p].coords;
      if (!line || line.length < 2) continue;
      var near = 0, sum = 0;
      for (var s = 0; s < samples.length; s++) {
        var d = pointToPolyline(samples[s], line);
        sum += d;
        if (d <= tol) near++;
      }
      var coverage = near / samples.length;
      var mean = sum / samples.length;
      if (coverage < minCoverage) continue;
      // Prefer higher coverage; for a tie, the piste the run hugs more tightly (lower mean).
      if (!best || coverage > best.coverage + 0.05 ||
          (Math.abs(coverage - best.coverage) <= 0.05 && mean < best.meanDist)) {
        best = {
          id: pistes[p].id, name: pistes[p].name, difficulty: pistes[p].difficulty,
          diffKey: pistes[p].diffKey, color: pistes[p].color,
          coverage: coverage, meanDist: mean
        };
      }
    }
    return best;
  }

  // ---- explored map / % of resort skied (#8) ----------------------------------------------
  // A piste counts as "skied" if enough of ITS vertices lie near SOME track the skier recorded.
  // (Vertex-coverage, not run-matching, so a piste skied across several visits still counts.)
  // tracks = array of [[lat,lng],...]. Returns a Set-like {} of skied piste ids + a summary.
  function pisteSkied(piste, tracks, opts) {
    opts = opts || {};
    var tol = opts.tol || 35, need = opts.minCoverage || 0.5, maxV = opts.maxVertices || 30;
    var verts = piste.coords;
    if (!verts || verts.length < 2 || !tracks || !tracks.length) return false;
    var step = Math.max(1, Math.floor(verts.length / maxV));
    var checked = 0, near = 0;
    for (var i = 0; i < verts.length; i += step) {
      checked++;
      var hit = false;
      for (var t = 0; t < tracks.length && !hit; t++) {
        if (pointToPolyline(verts[i], tracks[t]) <= tol) hit = true;
      }
      if (hit) near++;
    }
    return checked > 0 && (near / checked) >= need;
  }
  function exploredStats(pistes, tracks, opts) {
    var skied = {}, nSkied = 0, named = 0;
    for (var i = 0; i < pistes.length; i++) {
      if (pistes[i].name) named++;
      if (pisteSkied(pistes[i], tracks, opts)) { skied[pistes[i].id] = true; nSkied++; }
    }
    return { skied: skied, nSkied: nSkied, total: pistes.length, named: named,
             pct: pistes.length ? Math.round(nSkied / pistes.length * 100) : 0 };
  }

  // ---- GeoJSON for MapLibre (3D) ----------------------------------------------------------
  // Build a FeatureCollection of piste + lift LineStrings (GeoJSON is [lng,lat]). The 3D map adds
  // one line layer per difficulty plus a lift layer, all styled in code — no raster piste tiles.
  function toGeoJSON(data) {
    var feats = [];
    function push(f, extra) {
      var c = []; for (var i = 0; i < f.coords.length; i++) c.push([f.coords[i][1], f.coords[i][0]]);
      var props = { kind: f.kind };
      for (var k in extra) props[k] = extra[k];
      feats.push({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: c } });
    }
    (data.pistes || []).forEach(function (p) { push(p, { diffKey: p.diffKey, color: p.color, name: p.name }); });
    (data.lifts || []).forEach(function (l) { push(l, { type: l.type, name: l.name }); });
    return { type: "FeatureCollection", features: feats };
  }

  var api = {
    DIFF: DIFF, LIFT_COLOR: LIFT_COLOR,
    difficultyInfo: difficultyInfo, difficultyColor: difficultyColor, difficultyRank: difficultyRank,
    liftLabel: liftLabel, isPassengerLift: isPassengerLift,
    overpassQuery: overpassQuery, bboxKey: bboxKey,
    parse: parse,
    haversine: haversine, pointToSegment: pointToSegment, pointToPolyline: pointToPolyline,
    matchRunToPiste: matchRunToPiste, pisteSkied: pisteSkied, exploredStats: exploredStats,
    toGeoJSON: toGeoJSON
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SkiMap = api;
})(typeof window !== "undefined" ? window : globalThis);
