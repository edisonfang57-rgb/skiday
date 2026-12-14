/* SkiDay — winter look for the 3D map (snow-tinted terrain + trees drawn on the phone).
 *
 * Plain script, no build step. In the browser it sets window.SkiWinter3D; in Node it is
 * module.exports, so the pure maths below can be unit-tested (see tests/winter3d.test.mjs).
 *
 * Two halves, kept apart on purpose so a native (Swift / Xcode) port can lift the first half
 * line-for-line and only rewrite the second:
 *
 *   1. PURE LOGIC — tile maths, Terrarium elevation decoding, "is this pixel forest / water /
 *      open snow?", the snow colour blend, and deterministic tree placement. No DOM, no WebGL,
 *      no MapLibre. Every function takes numbers/typed arrays and returns numbers/typed arrays.
 *      NATIVE PORT: translate these to Swift as-is (they are just loops over RGBA bytes).
 *
 *   2. MAPLIBRE GLUE — a custom "skisnow://" tile protocol that re-colours the Esri satellite
 *      tiles on the device, the 3D style (hillshade, sky, fog), a WebGL custom layer that draws
 *      instanced low-poly conifers, and an "offline pack" prefetcher.
 *      NATIVE PORT: this is the part that changes. See README "Moving to Xcode".
 *
 * Nothing here needs a server or an API key. The only network inputs are the same free tiles
 * the app already used (Esri World Imagery + AWS Terrarium DEM + OpenSnowMap), which the
 * service worker caches, so once an area has been seen (or saved) it renders with no signal.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------------------------------------
  // Config. All tunables live here so they can be tweaked from the console or a future
  // settings screen (SkiWinter3D.config.snowlineM = 1500, then re-open 3D).
  // ------------------------------------------------------------------------------------------
  var config = {
    enabled: true,          // false = the old plain-satellite 3D look
    trees: true,            // draw on-device trees
    exaggeration: 1.45,     // terrain vertical exaggeration (must match the style's terrain)
    snowlineM: 0,           // metres. 0 = whole mountain is in winter. e.g. 1400 for a spring day at Thredbo
    snowlineBlendM: 200,    // soft band either side of the snowline
    openSnow: 0.94,         // how white open ground (runs, meadows, rock benches) goes, 0..1
    forestSnow: 0.30,       // how much snow shows through forest canopy, 0..1
    forestLum: 0.36,        // pixels darker than this (0..1 luminance) start to count as forest
    treelineM: 2300,        // no trees above this elevation
    maxTreeSlopeDeg: 42,    // no trees on cliffs steeper than this
    treeTileZoom: 14,       // trees are planted per z14 tile (~1.8 km wide at 43° lat)
    treeRing: 1,            // 1 = 3x3 tiles around the view centre
    spacingNearM: 13,       // grid spacing for candidate trees in the centre tile
    spacingFarM: 20,        // ... and in the ring around it
    capNear: 7000,          // max trees in the centre tile
    capFar: 1100,           // max trees in each ring tile
    minZoom: 12.8,          // trees are hidden when zoomed out further than this
    treeMinH: 9, treeMaxH: 21, // metres; Hokkaido / Alpine conifers and birch
    sun: { azimuthDeg: 335, altitudeDeg: 38 } // same direction as the hillshade light (NNW)
  };

  var EARTH_CIRC = 40075016.686; // metres at the equator

  // ------------------------------------------------------------------------------------------
  // 1. PURE LOGIC
  // ------------------------------------------------------------------------------------------
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function smoothstep(e0, e1, x) { var t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }

  function lngToMercX(lng) { return (lng + 180) / 360; }
  function latToMercY(lat) {
    var s = Math.sin(lat * Math.PI / 180);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }
  function mercYToLat(y) { return 360 / Math.PI * Math.atan(Math.exp((180 - y * 360) * Math.PI / 180)) - 90; }
  /** Tile (x,y) containing lng/lat at zoom z (slippy-map / XYZ scheme). */
  function lngLatToTile(lng, lat, z) {
    var n = Math.pow(2, z);
    return { z: z, x: Math.floor(lngToMercX(lng) * n), y: Math.floor(latToMercY(lat) * n) };
  }
  /** Width of one tile at zoom z and latitude lat, in metres. */
  function tileWidthM(z, lat) { return EARTH_CIRC * Math.cos(lat * Math.PI / 180) / Math.pow(2, z); }
  /** Mercator units (world = 1) per metre at latitude lat. */
  function mercPerMeter(lat) { return 1 / (EARTH_CIRC * Math.cos(lat * Math.PI / 180)); }

  /** AWS / Mapzen Terrarium encoding: height = R*256 + G + B/256 - 32768 (metres). */
  function decodeTerrarium(r, g, b) { return r * 256 + g + b / 256 - 32768; }

  /** Bilinear elevation from a Terrarium RGBA tile (w x h) at fractional pixel (px,py). */
  function sampleElevation(dem, w, h, px, py) {
    var x = clamp(px - 0.5, 0, w - 1), y = clamp(py - 0.5, 0, h - 1);
    var x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    var fx = x - x0, fy = y - y0;
    function e(xx, yy) { var i = (yy * w + xx) * 4; return decodeTerrarium(dem[i], dem[i + 1], dem[i + 2]); }
    return (e(x0, y0) * (1 - fx) + e(x1, y0) * fx) * (1 - fy) + (e(x0, y1) * (1 - fx) + e(x1, y1) * fx) * fy;
  }
  /** Slope in degrees from a Terrarium tile, at pixel (px,py), given metres per pixel. */
  function slopeDeg(dem, w, h, px, py, mPerPx) {
    var dx = (sampleElevation(dem, w, h, px + 1, py) - sampleElevation(dem, w, h, px - 1, py)) / (2 * mPerPx);
    var dy = (sampleElevation(dem, w, h, px, py + 1) - sampleElevation(dem, w, h, px, py - 1)) / (2 * mPerPx);
    return Math.atan(Math.sqrt(dx * dx + dy * dy)) * 180 / Math.PI;
  }

  /**
   * Rough land-cover read of one satellite pixel (0..255 channels). Returns 0..1 scores.
   * Not machine learning — a few colour rules that hold up for mountain imagery:
   *   water  = noticeably bluer than it is red or green, and not bright (bright blue-white = snow)
   *   forest = dark (conifer canopy is the darkest thing on a mountain), or mid-dark and green
   *   snow   = already bright and grey-white (winter imagery) — left alone, it is already snow
   */
  function classifyPixel(r, g, b, cfg) {
    cfg = cfg || config;
    var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    var water = clamp((b - Math.max(r, g) - 6) / 34, 0, 1) * clamp((0.5 - lum) / 0.15, 0, 1);
    var dark = clamp((cfg.forestLum - lum) / 0.14, 0, 1);
    var greenEx = (g - (r + b) / 2) / 255;
    var greenDark = clamp(greenEx * 7, 0, 1) * clamp((0.46 - lum) / 0.14, 0, 1);
    var forest = Math.max(dark, greenDark) * (1 - water);
    var snow = clamp((lum - 0.72) / 0.15, 0, 1);
    forest *= 1 - snow;
    return { lum: lum, water: water, forest: forest, snow: snow };
  }

  /**
   * Winter colour for one satellite pixel. elevM may be null (unknown -> treated as above the
   * snowline). n is a small per-pixel noise value in -1..1 for snow texture. Writes into out[o..o+2].
   */
  function snowPixel(r, g, b, elevM, n, cfg, out, o) {
    cfg = cfg || config;
    var c = classifyPixel(r, g, b, cfg);
    var cover = 1;
    if (cfg.snowlineM > 0 && elevM != null) cover = smoothstep(cfg.snowlineM - cfg.snowlineBlendM, cfg.snowlineM + cfg.snowlineBlendM, elevM);
    // Cool + desaturate the source first so summer greens/browns stop reading as summer.
    var grey = c.lum * 255;
    var k = 0.55 * cover;
    var cr = r + (grey * 0.86 - r) * k, cg = g + (grey * 0.95 - g) * k, cb = b + (grey * 1.08 + 6 - b) * k;
    // Forest canopy: push toward a dark blue-green so it reads as snowy conifers from above.
    var f = c.forest * cover;
    cr += (34 - cr) * f * 0.35; cg += (52 - cg) * f * 0.35; cb += (54 - cb) * f * 0.35;
    // Snow: cool white with a little grain.
    var sr = 238 + n * 7, sg = 243 + n * 6, sb = 251 + n * 3;
    var amt = cover * (c.forest * cfg.forestSnow + (1 - c.forest) * cfg.openSnow) * (1 - c.water * 0.75);
    amt = Math.max(amt, c.snow); // already-white pixels stay white
    out[o] = clamp(Math.round(cr + (sr - cr) * amt), 0, 255);
    out[o + 1] = clamp(Math.round(cg + (sg - cg) * amt), 0, 255);
    out[o + 2] = clamp(Math.round(cb + (sb - cb) * amt), 0, 255);
  }

  /** Deterministic 0..1 hash of integers — same trees every time you look at the same slope. */
  function hash3(a, b, c) {
    var h = (a | 0) * 374761393 + (b | 0) * 668265263 + (c | 0) * 2147483647;
    h = (h ^ (h >>> 13)) >>> 0; h = Math.imul(h, 1274126177) >>> 0; h = (h ^ (h >>> 16)) >>> 0;
    return h / 4294967296;
  }

  /** Re-colour a whole RGBA tile in place (sat = Uint8ClampedArray). demFn(px,py) -> metres|null. */
  function snowTile(sat, w, h, demFn, seed, cfg) {
    cfg = cfg || config;
    for (var py = 0; py < h; py++) {
      for (var px = 0; px < w; px++) {
        var i = (py * w + px) * 4;
        var n = hash3(px + seed * 7, py, seed) * 2 - 1;
        snowPixel(sat[i], sat[i + 1], sat[i + 2], demFn ? demFn(px, py) : null, n, cfg, sat, i);
      }
    }
    return sat;
  }

  /**
   * Plant trees in one tile. sat and dem are RGBA arrays for the SAME tile (z,x,y), w x h.
   * Returns Float64Array of [mercX, mercY, elevM, heightM, rotationRad, tint] per tree.
   * Trees go only where the imagery looks like forest, below the treeline, and off cliffs.
   */
  function placeTrees(z, x, y, sat, sw, sh, dem, dw, dh, spacingM, cap, cfg) {
    cfg = cfg || config;
    var n = Math.pow(2, z);
    var latC = mercYToLat((y + 0.5) / n);
    var widthM = tileWidthM(z, latC);
    var cells = Math.max(1, Math.floor(widthM / spacingM));
    var demMPerPx = widthM / dw;
    var cand = [];
    for (var j = 0; j < cells; j++) {
      for (var i = 0; i < cells; i++) {
        var u = (i + 0.15 + 0.7 * hash3(x * 4096 + i, y * 4096 + j, 11)) / cells;
        var v = (j + 0.15 + 0.7 * hash3(x * 4096 + i, y * 4096 + j, 23)) / cells;
        // forest score = average of a 3x3 pixel patch, so single dark pixels don't sprout trees
        var spx = Math.floor(u * sw), spy = Math.floor(v * sh), fs = 0, cnt = 0;
        for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
          var qx = clamp(spx + dx, 0, sw - 1), qy = clamp(spy + dy, 0, sh - 1), q = (qy * sw + qx) * 4;
          fs += classifyPixel(sat[q], sat[q + 1], sat[q + 2], cfg).forest; cnt++;
        }
        fs /= cnt;
        if (fs < 0.5) continue;
        if (hash3(x * 4096 + i, y * 4096 + j, 37) > fs) continue; // thinner at forest edges
        var dpx = u * dw, dpy = v * dh;
        var elev = sampleElevation(dem, dw, dh, dpx, dpy);
        if (elev > cfg.treelineM || elev < -2) continue;
        if (slopeDeg(dem, dw, dh, dpx, dpy, demMPerPx) > cfg.maxTreeSlopeDeg) continue;
        cand.push(i, j, u, v, elev);
      }
    }
    var total = cand.length / 5;
    var keep = total > cap ? cap / total : 1;
    var out = [];
    for (var c = 0; c < cand.length; c += 5) {
      var ci = cand[c], cj = cand[c + 1];
      if (keep < 1 && hash3(x * 4096 + ci, y * 4096 + cj, 53) > keep) continue;
      var hgt = cfg.treeMinH + (cfg.treeMaxH - cfg.treeMinH) * hash3(x * 4096 + ci, y * 4096 + cj, 71);
      out.push((x + cand[c + 2]) / n, (y + cand[c + 3]) / n, cand[c + 4], hgt,
        hash3(x * 4096 + ci, y * 4096 + cj, 89) * Math.PI * 2, hash3(x * 4096 + ci, y * 4096 + cj, 97));
    }
    return new Float64Array(out);
  }

  /** Tiles to plant around a centre tile: the centre first (it gets the densest planting). */
  function treeTiles(centerTile, ring) {
    var list = [{ z: centerTile.z, x: centerTile.x, y: centerTile.y, near: true }];
    for (var dy = -ring; dy <= ring; dy++) for (var dx = -ring; dx <= ring; dx++) {
      if (!dx && !dy) continue;
      list.push({ z: centerTile.z, x: centerTile.x + dx, y: centerTile.y + dy, near: false });
    }
    return list;
  }

  /** Every tile (z,x,y) within radiusM of lng/lat for zooms zMin..zMax — used by the offline pack. */
  function tilesAround(lng, lat, radiusM, zMin, zMax) {
    var out = [];
    var dLat = radiusM / 111320, dLng = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
    for (var z = zMin; z <= zMax; z++) {
      var a = lngLatToTile(lng - dLng, lat + dLat, z), b = lngLatToTile(lng + dLng, lat - dLat, z);
      for (var ty = a.y; ty <= b.y; ty++) for (var tx = a.x; tx <= b.x; tx++) out.push({ z: z, x: tx, y: ty });
    }
    return out;
  }

  /**
   * Low-poly conifer, unit height, three stacked cones. Per vertex: x,y,z, nx,ny,nz, snow(0..1).
   * Flat-shaded (one normal per face) for a clean stylised look; apex vertices are snowy.
   */
  function coniferMesh(sides) {
    sides = sides || 7;
    var tiers = [ // [baseZ, radius, apexZ]
      [0.10, 0.36, 0.62],
      [0.34, 0.29, 0.83],
      [0.58, 0.20, 1.00]
    ];
    var v = [];
    function push(p, nrm, s) { v.push(p[0], p[1], p[2], nrm[0], nrm[1], nrm[2], s); }
    function faceNormal(a, b, c) {
      var ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
      var nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; } // side faces point up/out
      return [nx / l, ny / l, nz / l];
    }
    tiers.forEach(function (t, ti) {
      var apex = [0, 0, t[2]];
      for (var s = 0; s < sides; s++) {
        var a0 = s / sides * Math.PI * 2, a1 = (s + 1) / sides * Math.PI * 2;
        var p0 = [Math.cos(a0) * t[1], Math.sin(a0) * t[1], t[0]], p1 = [Math.cos(a1) * t[1], Math.sin(a1) * t[1], t[0]];
        var nrm = faceNormal(apex, p0, p1);
        push(apex, nrm, ti === 2 ? 1 : 0.85); push(p0, nrm, 0.05); push(p1, nrm, 0.05);
        if (ti === 0) { // dark underside of the lowest tier, seen from low angles
          push([0, 0, t[0]], [0, 0, -1], 0); push(p1, [0, 0, -1], 0); push(p0, [0, 0, -1], 0);
        }
      }
    });
    return new Float32Array(v);
  }

  /** Column-major 4x4 multiply (Float64 for precision; uploaded as Float32 at the end). */
  function mat4Mul(a, b) {
    var o = new Float64Array(16);
    for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return o;
  }
  /** matrix * translate(t) * scale(k): local metres -> clip space, built in Float64. */
  function modelMatrix(mercMatrix, tx, ty, tz, k) {
    var m = new Float64Array([k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, tx, ty, tz, 1]);
    return mat4Mul(mercMatrix, m);
  }

  var pure = {
    clamp: clamp, smoothstep: smoothstep, lngToMercX: lngToMercX, latToMercY: latToMercY, mercYToLat: mercYToLat,
    lngLatToTile: lngLatToTile, tileWidthM: tileWidthM, mercPerMeter: mercPerMeter, decodeTerrarium: decodeTerrarium,
    sampleElevation: sampleElevation, slopeDeg: slopeDeg, classifyPixel: classifyPixel, snowPixel: snowPixel,
    snowTile: snowTile, hash3: hash3, placeTrees: placeTrees, treeTiles: treeTiles, tilesAround: tilesAround,
    coniferMesh: coniferMesh, mat4Mul: mat4Mul, modelMatrix: modelMatrix
  };

  // ------------------------------------------------------------------------------------------
  // 2. MAPLIBRE GLUE (browser only)
  // ------------------------------------------------------------------------------------------
  var URLS = {
    sat: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    dem: "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
    pistes: "https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png",
    maplibreJs: "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js",
    maplibreCss: "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css"
  };
  var DEM_MAXZOOM = 15;
  function tileUrl(tpl, z, x, y) { return tpl.replace("{z}", z).replace("{x}", x).replace("{y}", y); }

  // Decoded tile pixels, small LRU (each 256x256 tile is 256 KB). Underlying bytes come from the
  // service-worker cache when offline, so this works with no signal for areas already seen.
  var pxCache = new Map(), PX_CACHE_MAX = 40, scratch = null;
  function decodeToPixels(blob) {
    return createImageBitmap(blob).then(function (bmp) {
      var w = bmp.width, h = bmp.height;
      if (!scratch) scratch = document.createElement("canvas");
      scratch.width = w; scratch.height = h;
      var ctx = scratch.getContext("2d", { willReadFrequently: true });
      ctx.clearRect(0, 0, w, h); ctx.drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
      return { w: w, h: h, data: ctx.getImageData(0, 0, w, h).data };
    });
  }
  function getPixels(url, keep) {
    if (pxCache.has(url)) { var hit = pxCache.get(url); pxCache.delete(url); pxCache.set(url, hit); return hit; }
    var p = fetch(url, { mode: "cors" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
      return r.blob();
    }).then(decodeToPixels);
    if (keep) {
      pxCache.set(url, p);
      p.catch(function () { pxCache.delete(url); });
      while (pxCache.size > PX_CACHE_MAX) pxCache.delete(pxCache.keys().next().value);
    }
    return p;
  }

  /** DEM lookup for any satellite tile: uses the parent Terrarium tile when z > 15. */
  function demLookupFor(z, x, y, w, h) {
    var dz = Math.min(z, DEM_MAXZOOM), sh = z - dz, f = Math.pow(2, sh);
    var dx = Math.floor(x / f), dy = Math.floor(y / f);
    return getPixels(tileUrl(URLS.dem, dz, dx, dy), true).then(function (dem) {
      var ox = (x - dx * f) / f * dem.w, oy = (y - dy * f) / f * dem.h, s = dem.w / f / w;
      return function (px, py) { return sampleElevation(dem.data, dem.w, dem.h, ox + (px + 0.5) * s, oy + (py + 0.5) * s); };
    });
  }

  // "skisnow://sat/{z}/{x}/{y}" -> Esri tile re-coloured for winter, done on the phone.
  // NATIVE PORT: in Swift this becomes a URLProtocol (or a tile-source callback) that runs the
  // same snowTile() loop on the CGImage bytes.
  var protocolInstalled = false;
  function installProtocol(maplibregl) {
    if (protocolInstalled || !maplibregl || !maplibregl.addProtocol) return;
    protocolInstalled = true;
    maplibregl.addProtocol("skisnow", function (params) {
      var m = /skisnow:\/\/sat\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
      if (!m) return Promise.reject(new Error("bad skisnow url"));
      var z = +m[1], x = +m[2], y = +m[3];
      var satUrl = tileUrl(URLS.sat, z, x, y);
      return fetch(satUrl, { mode: "cors" }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.blob();
      }).then(function (blob) {
        return decodeToPixels(blob).then(function (sat) {
          var demP = config.snowlineM > 0 ? demLookupFor(z, x, y, sat.w, sat.h).catch(function () { return null; }) : Promise.resolve(null);
          return demP.then(function (demFn) {
            snowTile(sat.data, sat.w, sat.h, demFn, (x * 31 + y) & 1023, config);
            var cv = document.createElement("canvas"); cv.width = sat.w; cv.height = sat.h;
            cv.getContext("2d").putImageData(new ImageData(sat.data, sat.w, sat.h), 0, 0);
            return createImageBitmap(cv);
          });
        }, function () {
          // Pixels unreadable (very old browser / CORS change) — show the plain photo instead.
          return createImageBitmap(blob);
        });
      }).then(function (bmp) { return { data: bmp }; });
    });
  }

  /** The 3D style. Winter on: snow-tinted imagery + blue-shadow hillshade + winter sky/fog. */
  function style(opts) {
    opts = opts || {};
    var winter = config.enabled && opts.winter !== false;
    var s = {
      version: 8,
      sources: {
        sat: { type: "raster", tiles: [winter ? "skisnow://sat/{z}/{x}/{y}" : URLS.sat], tileSize: 256, maxzoom: 19,
          attribution: "Imagery © Esri, Maxar, Earthstar Geographics" },
        pistes: { type: "raster", tiles: [URLS.pistes], tileSize: 256, maxzoom: 18, attribution: "pistes © OpenSnowMap.org" },
        dem: { type: "raster-dem", tiles: [URLS.dem], tileSize: 256, maxzoom: DEM_MAXZOOM, encoding: "terrarium",
          attribution: "Elevation © AWS Terrain Tiles" }
      },
      layers: [{ id: "sat", type: "raster", source: "sat" }],
      terrain: { source: "dem", exaggeration: config.exaggeration }
    };
    if (winter) {
      // Separate DEM source for hillshade (MapLibre recommends it); same URLs, so same cache.
      s.sources.hs = { type: "raster-dem", tiles: [URLS.dem], tileSize: 256, maxzoom: DEM_MAXZOOM, encoding: "terrarium" };
      s.layers[0].paint = { "raster-contrast": 0.08, "raster-fade-duration": 150 };
      // Terrain in MapLibre is unlit, so on white snow the relief disappears. Hillshade brings it
      // back with cold blue shadows and a warm-white sunny side, lit from the NNW like the trees.
      s.layers.push({ id: "snow-shade", type: "hillshade", source: "hs", paint: {
        "hillshade-illumination-direction": config.sun.azimuthDeg,
        "hillshade-exaggeration": 0.5,
        "hillshade-shadow-color": "#3f557f",
        "hillshade-accent-color": "#556a90",
        "hillshade-highlight-color": "#fffdf4"
      } });
      s.sky = { "sky-color": "#7fb4e6", "horizon-color": "#dfeaf6", "fog-color": "#e9f0f8",
        "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.7, "fog-ground-blend": 0.55, "atmosphere-blend": 0.6 };
    }
    s.layers.push({ id: "pistes", type: "raster", source: "pistes", paint: { "raster-opacity": 0.92 } });
    return s;
  }

  // ---- on-device trees: a WebGL custom layer drawing one instanced conifer mesh -------------
  // NATIVE PORT: same idea maps to a Metal / RealityKit instanced draw (one mesh, N transforms),
  // or MapLibre Native's custom style layer. placeTrees() output is the instance list.
  var VS = [
    "attribute vec3 a_pos; attribute vec3 a_nrm; attribute float a_snow;",
    "attribute vec4 a_inst; attribute vec2 a_inst2;", // x,y (m from origin), elev (m), height (m) | rot, tint
    "uniform mat4 u_m; uniform vec3 u_sun; uniform float u_exag; uniform vec2 u_center; uniform float u_fadeR;",
    "uniform vec3 u_fog; uniform float u_fogNear; uniform float u_fogFar;",
    "varying vec3 v_col;",
    "void main(){",
    "  float c = cos(a_inst2.x), s = sin(a_inst2.x);",
    "  float d = length(a_inst.xy);",
    "  float h = a_inst.w * (1.0 - smoothstep(u_fadeR * 0.82, u_fadeR, max(abs(a_inst.x), abs(a_inst.y))));",
    "  vec3 p = vec3(c*a_pos.x - s*a_pos.y, s*a_pos.x + c*a_pos.y, a_pos.z) * h;",
    "  vec3 n = vec3(c*a_nrm.x - s*a_nrm.y, s*a_nrm.x + c*a_nrm.y, a_nrm.z);",
    "  vec3 w = vec3(a_inst.xy, a_inst.z * u_exag - 1.5 * u_exag) + p;",
    "  gl_Position = u_m * vec4(w, 1.0);",
    "  float lit = 0.5 + 0.5 * max(dot(n, u_sun), 0.0);",
    "  vec3 green = mix(vec3(0.10, 0.20, 0.16), vec3(0.17, 0.27, 0.18), a_inst2.y);",
    "  vec3 snowc = vec3(0.90, 0.94, 1.0);",
    "  vec3 col = mix(green, snowc, smoothstep(0.25, 0.9, a_snow) * (0.75 + 0.25 * n.z)) * lit;",
    "  float fog = smoothstep(u_fogNear, u_fogFar, length(a_inst.xy - u_center));",
    "  v_col = mix(col, u_fog, fog * 0.85);",
    "}"
  ].join("\n");
  var FS = "precision mediump float; varying vec3 v_col; void main(){ gl_FragColor = vec4(v_col, 1.0); }";

  function compile(gl, type, src) {
    var sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  }

  /** Creates the custom layer. getMap() must return the maplibre map (for transform/centre). */
  function createTreeLayer() {
    var L = {
      id: "trees", type: "custom", renderingMode: "3d",
      count: 0, origin: null, loadingKey: null, shownKey: null, stats: { tiles: 0, trees: 0, ms: 0 },
      onAdd: function (map, gl) {
        this.map = map; this.gl = gl;
        this.webgl2 = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
        this.inst = this.webgl2 ? null : gl.getExtension("ANGLE_instanced_arrays");
        this.vaoExt = this.webgl2 ? null : gl.getExtension("OES_vertex_array_object");
        if (!this.webgl2 && !this.inst) { this.disabled = true; return; } // no instancing: skip trees quietly
        var p = gl.createProgram();
        gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
        ["a_pos", "a_nrm", "a_snow", "a_inst", "a_inst2"].forEach(function (n, i) { gl.bindAttribLocation(p, i, n); });
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        this.prog = p;
        this.u = {};
        var self = this;
        ["u_m", "u_sun", "u_exag", "u_center", "u_fadeR", "u_fog", "u_fogNear", "u_fogFar"].forEach(function (n) { self.u[n] = gl.getUniformLocation(p, n); });
        var mesh = coniferMesh(7);
        this.meshVerts = mesh.length / 7;
        this.meshBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuf); gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
        this.instBuf = gl.createBuffer();
        if (this.webgl2) this.vao = gl.createVertexArray();
        var az = config.sun.azimuthDeg * Math.PI / 180, al = config.sun.altitudeDeg * Math.PI / 180;
        this.sun = [Math.sin(az) * Math.cos(al), -Math.cos(az) * Math.cos(al), Math.sin(al)]; // x east, y south, z up
        this._onMove = function () { self.refresh(); };
        map.on("moveend", this._onMove);
        this.refresh();
      },
      onRemove: function (map) { if (this._onMove) map.off("moveend", this._onMove); },
      /** Re-plant when the view centre moves to a different z14 tile. */
      refresh: function () {
        if (this.disabled || !config.trees) return;
        var map = this.map, z = config.treeTileZoom;
        if (map.getZoom() < config.minZoom - 0.5) return;
        var c = map.getCenter(), ct = lngLatToTile(c.lng, c.lat, z), key = z + "/" + ct.x + "/" + ct.y;
        if (key === this.shownKey || key === this.loadingKey) return;
        this.loadingKey = key;
        var self = this, t0 = (root.performance || Date).now();
        var tiles = treeTiles(ct, config.treeRing);
        Promise.all(tiles.map(function (t) {
          return Promise.all([getPixels(tileUrl(URLS.sat, t.z, t.x, t.y), true), getPixels(tileUrl(URLS.dem, t.z, t.x, t.y), true)])
            .then(function (r) {
              return placeTrees(t.z, t.x, t.y, r[0].data, r[0].w, r[0].h, r[1].data, r[1].w, r[1].h,
                t.near ? config.spacingNearM : config.spacingFarM, t.near ? config.capNear : config.capFar, config);
            }, function () { return null; }); // tile not cached and offline: no trees there, no error
        })).then(function (lists) {
          if (self.loadingKey !== key) return; // superseded by a newer move
          var n = Math.pow(2, z);
          var ox = (ct.x + 0.5) / n, oy = (ct.y + 0.5) / n, lat0 = mercYToLat(oy), k = mercPerMeter(lat0);
          var total = 0, okTiles = 0;
          lists.forEach(function (l) { if (l) { total += l.length / 6; okTiles++; } });
          var buf = new Float32Array(total * 6), o = 0;
          lists.forEach(function (l) {
            if (!l) return;
            for (var i = 0; i < l.length; i += 6) {
              buf[o++] = (l[i] - ox) / k; buf[o++] = (l[i + 1] - oy) / k; buf[o++] = l[i + 2];
              buf[o++] = l[i + 3]; buf[o++] = l[i + 4]; buf[o++] = l[i + 5];
            }
          });
          var gl = self.gl;
          gl.bindBuffer(gl.ARRAY_BUFFER, self.instBuf); gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STATIC_DRAW);
          self.count = total; self.origin = { x: ox, y: oy, k: k, tileM: tileWidthM(z, lat0) };
          self.shownKey = key; self.loadingKey = null;
          self.stats = { tiles: okTiles, trees: total, ms: Math.round((root.performance || Date).now() - t0) };
          map.triggerRepaint();
        });
      },
      render: function (gl, matrix) {
        if (this.disabled || !config.trees || !this.count || !this.origin) return;
        var map = this.map;
        if (map.getZoom() < config.minZoom) return;
        var o = this.origin, tr = map.transform;
        // MapLibre 4.x: the custom-layer matrix is not shifted for the camera's terrain height,
        // so subtract it (this is what map.queryTerrainElevation() does internally).
        var camElev = (tr && typeof tr.elevation === "number") ? tr.elevation : 0;
        var M = modelMatrix(matrix, o.x, o.y, -camElev * o.k, o.k);
        var terr = map.getTerrain && map.getTerrain();
        var exag = terr && terr.exaggeration != null ? terr.exaggeration : config.exaggeration;
        var c = map.getCenter();
        var cx = (lngToMercX(c.lng) - o.x) / o.k, cy = (latToMercY(c.lat) - o.y) / o.k;

        gl.useProgram(this.prog);
        if (this.webgl2) gl.bindVertexArray(this.vao); else if (this.vaoExt) this.vaoExt.bindVertexArrayOES(null);
        gl.uniformMatrix4fv(this.u.u_m, false, new Float32Array(M));
        gl.uniform3fv(this.u.u_sun, this.sun);
        gl.uniform1f(this.u.u_exag, exag);
        gl.uniform2f(this.u.u_center, cx, cy);
        gl.uniform1f(this.u.u_fadeR, o.tileM * (config.treeRing + 0.5));
        gl.uniform3f(this.u.u_fog, 0.91, 0.94, 0.97);
        gl.uniform1f(this.u.u_fogNear, 1200); gl.uniform1f(this.u.u_fogFar, 4200);

        var div = this.webgl2 ? function (i, d) { gl.vertexAttribDivisor(i, d); } : function (i, d) { this.inst.vertexAttribDivisorANGLE(i, d); }.bind(this);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuf);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0); div(0, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 12); div(1, 0);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 28, 24); div(2, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 24, 0); div(3, 1);
        gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 24, 16); div(4, 1);
        gl.disable(gl.CULL_FACE);
        if (this.webgl2) gl.drawArraysInstanced(gl.TRIANGLES, 0, this.meshVerts, this.count);
        else this.inst.drawArraysInstancedANGLE(gl.TRIANGLES, 0, this.meshVerts, this.count);
        // leave GL the way MapLibre expects it (divisors are global state without a VAO)
        div(3, 0); div(4, 0);
        for (var i = 0; i < 5; i++) gl.disableVertexAttribArray(i);
        if (this.webgl2) gl.bindVertexArray(null);
      }
    };
    return L;
  }

  /**
   * Offline pack: download every tile the 3D view needs within radiusM of a point, so the
   * service worker has them for a day with no signal. onProgress(done, total, failed).
   * About 600 small tiles (roughly 10-15 MB) for the default 3 km radius.
   */
  function prefetchArea(lng, lat, radiusM, onProgress) {
    radiusM = radiusM || 3000;
    var urls = [URLS.maplibreJs, URLS.maplibreCss];
    tilesAround(lng, lat, radiusM, 11, 15).forEach(function (t) {
      urls.push(tileUrl(URLS.dem, t.z, t.x, t.y), tileUrl(URLS.sat, t.z, t.x, t.y), tileUrl(URLS.pistes, t.z, t.x, t.y));
    });
    // close-up detail (what you see when zoomed right in with the map tilted) near the centre
    tilesAround(lng, lat, Math.min(radiusM, 1800), 16, 16).concat(tilesAround(lng, lat, Math.min(radiusM, 900), 17, 17)).forEach(function (t) {
      urls.push(tileUrl(URLS.sat, t.z, t.x, t.y), tileUrl(URLS.pistes, t.z, t.x, t.y));
    });
    var i = 0, done = 0, failed = 0, total = urls.length;
    return new Promise(function (resolve) {
      function next() {
        if (i >= total) { if (done + failed >= total) resolve({ total: total, done: done, failed: failed }); return; }
        var u = urls[i++];
        fetch(u, { mode: "cors" }).then(function (r) { if (r.ok) done++; else failed++; }, function () { failed++; })
          .then(function () { if (onProgress) onProgress(done, total, failed); next(); });
      }
      for (var k = 0; k < 6; k++) next();
      if (!total) resolve({ total: 0, done: 0, failed: 0 });
    });
  }

  var api = { config: config, URLS: URLS, pure: pure, installProtocol: installProtocol, style: style,
    createTreeLayer: createTreeLayer, prefetchArea: prefetchArea };
  // pure functions also at the top level for convenience
  Object.keys(pure).forEach(function (k) { api[k] = pure[k]; });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SkiWinter3D = api;
})(typeof window !== "undefined" ? window : globalThis);
