#!/usr/bin/env node
// SkiDay 3D offline test — runs the real app in headless Chromium and checks that the winter
// 3D view (snow, trees, terrain) still renders after the network is cut.
//
//   npm i -D playwright && npx playwright install chromium     (once)
//   node tools/offline-test.mjs                                (real tiles, needs internet)
//   node tools/offline-test.mjs --stub                         (no tile servers needed, see below)
//
// What it does:
//   1. serves this folder on http://localhost:8642 (like GitHub Pages would)
//   2. ONLINE: opens the app, taps 3D with the old look (?winter3d=off) -> shots/before.png
//   3. ONLINE: taps 3D with the winter look, waits for snow tiles + trees  -> shots/after.png
//   4. ONLINE: taps "Save" (the offline pack) and waits for it to finish
//   5. OFFLINE: cuts the network, reloads, taps 3D again                 -> shots/offline.png
//      and FAILS unless the page loads, terrain + imagery tiles load, and trees are drawn.
//
// --stub replaces the outside world with stand-ins so the test runs anywhere (CI, a locked-down
// network): MapLibre/Leaflet come from npm, Terrarium elevation comes from the real AWS bucket
// (it's the one host --stub still needs), and the satellite photo is a fake drawn from that
// elevation (green forest below ~1000 m, clearings, grey rock up high). Good for checking the
// pipeline and offline behaviour; use the real mode (or your phone) to judge how it LOOKS.
//
// Options: --stub  --chromium <path>  --port <n>  --out <dir>  --lng <deg> --lat <deg> --zoom <z>
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const STUB = argv.includes("--stub");
const PORT = +opt("port", 8642);
const OUT = path.resolve(opt("out", path.join(ROOT, "_shots")));
const VIEW = { lng: +opt("lng", 140.686), lat: +opt("lat", 42.868), zoom: +opt("zoom", 14.6), pitch: 70, bearing: 200 };
fs.mkdirSync(OUT, { recursive: true });

const { chromium } = await import(process.env.SKIDAY_PLAYWRIGHT || "playwright");

// ---------- tiny static server for the repo ----------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".png": "image/png",
  ".webmanifest": "application/manifest+json", ".css": "text/css", ".json": "application/json" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream", "cache-control": "no-cache" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const BASE = `http://localhost:${PORT}/`;

// ---------- stub world (only with --stub) ----------
const crcT = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function pngEncode(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function pngDecode(buf) { // 8-bit RGB/RGBA, non-interlaced (what Terrarium tiles are)
  let o = 8, w, h, ct; const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString("ascii", o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; if (d[8] !== 8 || d[12]) throw new Error("unsupported png"); }
    if (type === "IDAT") idat.push(d);
    o += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0; if (!bpp) throw new Error("png colour type " + ct);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, px = new Uint8Array(stride * h), out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      let v = row[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  for (let i = 0, j = 0; i < w * h; i++, j += bpp) { out[i * 4] = px[j]; out[i * 4 + 1] = px[j + 1]; out[i * 4 + 2] = px[j + 2]; out[i * 4 + 3] = 255; }
  return { w, h, data: out };
}
const demCacheDir = path.join(os.tmpdir(), "skiday-dem-cache");
fs.mkdirSync(demCacheDir, { recursive: true });
function demBytes(z, x, y) { // curl honours HTTPS_PROXY / CA settings that Node's fetch may not
  const f = path.join(demCacheDir, `${z}-${x}-${y}.png`);
  if (!fs.existsSync(f)) execFileSync("curl", ["-sfL", "--max-time", "30", "-o", f, `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`]);
  return fs.readFileSync(f);
}
const h3 = (a, b, c) => { let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
function vnoise(x, y, s) { const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = h3(xi, yi, s), b = h3(xi + 1, yi, s), c = h3(xi, yi + 1, s), d = h3(xi + 1, yi + 1, s); return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v; }
const fakeSatCache = new Map();
function fakeSat(z, x, y) {
  const key = `${z}/${x}/${y}`; if (fakeSatCache.has(key)) return fakeSatCache.get(key);
  const dz = Math.min(z, 15), f = 2 ** (z - dz), dx = Math.floor(x / f), dy = Math.floor(y / f);
  const dem = pngDecode(demBytes(dz, dx, dy)), W = 256, out = new Uint8Array(W * W * 4);
  const el = (px, py) => { px = Math.max(0, Math.min(dem.w - 1, px | 0)); py = Math.max(0, Math.min(dem.h - 1, py | 0)); const i = (py * dem.w + px) * 4; return dem.data[i] * 256 + dem.data[i + 1] + dem.data[i + 2] / 256 - 32768; };
  for (let py = 0; py < W; py++) for (let px = 0; px < W; px++) {
    const sx = (x - dx * f + (px + 0.5) / W) / f * dem.w, sy = (y - dy * f + (py + 0.5) / W) / f * dem.h;
    const e = el(sx, sy), slope = Math.abs(el(sx + 1, sy) - el(sx - 1, sy)) + Math.abs(el(sx, sy + 1) - el(sx, sy - 1));
    const gx = (x + px / W) / 2 ** z * 2 ** 16, gy = (y + py / W) / 2 ** z * 2 ** 16; // world coords, ~240 m cells
    const n = vnoise(gx, gy, 1) * 0.6 + vnoise(gx * 4, gy * 4, 2) * 0.3 + vnoise(gx * 32, gy * 32, 3) * 0.1;
    const grain = (h3(px, py, z) - 0.5) * 18;
    let r, g, b;
    if (e < 2) { r = 25; g = 60; b = 95; }                                      // sea / lake
    else if (e < 1000 && n > 0.42) { r = 26 + grain; g = 50 + grain; b = 34 + grain; } // forest
    else if (e < 1150) { r = 125 + grain; g = 140 + grain; b = 92 + grain; }   // clearing / meadow
    else if (slope > 40) { r = 110 + grain; g = 108 + grain; b = 104 + grain; } // rock
    else { r = 140 + grain; g = 132 + grain; b = 100 + grain; }                // alpine scrub
    const i = (py * W + px) * 4; out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
  }
  const png = pngEncode(W, W, out); fakeSatCache.set(key, png); return png;
}
function npmFile(pkg, file) {
  const dir = path.join(os.tmpdir(), "skiday-npm", pkg.replace(/[@/]/g, "_"));
  if (!fs.existsSync(path.join(dir, "package"))) {
    fs.mkdirSync(dir, { recursive: true });
    const tgz = execFileSync("npm", ["pack", pkg, "--silent"], { cwd: dir }).toString().trim().split("\n").pop();
    execFileSync("tar", ["xzf", tgz], { cwd: dir });
  }
  return fs.readFileSync(path.join(dir, "package", file));
}
const BLANK = pngEncode(256, 256, new Uint8Array(256 * 256 * 4));
const CORS = { "access-control-allow-origin": "*" };
async function stubRoute(route) {
  const url = route.request().url();
  let m;
  try {
    if ((m = /unpkg\.com\/(maplibre-gl|leaflet)@([\d.]+)\/dist\/(.+)$/.exec(url)))
      return route.fulfill({ status: 200, headers: { ...CORS, "content-type": m[3].endsWith(".css") ? "text/css" : "text/javascript" }, body: npmFile(`${m[1]}@${m[2]}`, "dist/" + m[3]) });
    if ((m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(url)))
      return route.fulfill({ status: 200, headers: { ...CORS, "content-type": "image/png" }, body: demBytes(+m[1], +m[2], +m[3]) });
    if ((m = /World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)/.exec(url))) // note: {z}/{y}/{x}
      return route.fulfill({ status: 200, headers: { ...CORS, "content-type": "image/png" }, body: fakeSat(+m[1], +m[3], +m[2]) });
    if (/opensnowmap|tile\.openstreetmap|opentopomap/.test(url))
      return route.fulfill({ status: 200, headers: { ...CORS, "content-type": "image/png" }, body: BLANK });
    if (url.startsWith(BASE)) return route.continue();
    return route.abort(); // fonts, forecast API etc. — not needed for this test
  } catch (e) { console.warn("stub failed", url, e.message); return route.abort(); }
}

// ---------- the test ----------
const results = [];
const check = (ok, msg) => { results.push({ ok, msg }); console.log((ok ? "  PASS " : "  FAIL ") + msg); };

const browser = await chromium.launch({ executablePath: opt("chromium", undefined), headless: true,
  args: (process.env.SKIDAY_CHROMIUM_ARGS || "").split(" ").filter(Boolean) });
const ctx = await browser.newContext({ viewport: { width: 430, height: 860 }, deviceScaleFactor: 2,
  serviceWorkers: "allow", permissions: [] });
let offline = false;
if (STUB) await ctx.route("**/*", (r) => offline && !r.request().url().startsWith(BASE) ? r.abort("internetdisconnected") : stubRoute(r));
const net = { failed: 0, tiles: 0 };
ctx.on("requestfailed", (r) => {
  const why = (r.failure() || {}).errorText || "";
  if (/ERR_ABORTED/.test(why)) return; // MapLibre cancels tiles it no longer needs when the view jumps
  if (/arcgis|terrarium/.test(r.url())) { net.failed++; if (net.failed <= 5) console.log("  missing:", why, r.url()); }
});

async function open3D(page, query) {
  await page.goto(BASE + "index.html?debug3d" + (query || ""), { waitUntil: "load" });
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
  await page.evaluate(() => { const b = document.getElementById("banner"); if (b) b.classList.remove("show"); });
  await page.click("#btn3d");
  await page.waitForFunction(() => window.__map3d && window.__map3d.loaded && document.getElementById("map3d").classList.contains("show"), null, { timeout: 30000 });
  await page.evaluate((v) => window.__map3d.jumpTo({ center: [v.lng, v.lat], zoom: v.zoom, pitch: v.pitch, bearing: v.bearing }), VIEW);
  await page.evaluate(() => window.__map3d.fire("moveend"));
  // wait for every source to settle and the tree layer (if any) to finish planting
  await page.waitForFunction(() => {
    const m = window.__map3d, t = m.getLayer("trees");
    const treesDone = !t || !t.implementation || (t.implementation.shownKey && !t.implementation.loadingKey);
    return m.areTilesLoaded() && treesDone;
  }, null, { timeout: 90000, polling: 500 }).catch(() => {});
  await page.waitForTimeout(1500);
  await page.evaluate(() => { const b = document.getElementById("banner"); if (b) b.classList.remove("show"); });
  return page.evaluate(() => {
    const m = window.__map3d, t = m.getLayer("trees"), st = m.getStyle();
    const notLoaded = Object.keys(st.sources).filter((id) => { try { return !m.isSourceLoaded(id); } catch (e) { return false; } });
    return { tilesLoaded: m.areTilesLoaded(), notLoaded, trees: t && t.implementation ? t.implementation.stats : null,
      satUrl: st.sources.sat.tiles[0], hasHillshade: !!m.getLayer("snow-shade"), online: navigator.onLine };
  });
}

console.log(`SkiDay 3D offline test (${STUB ? "stub tiles" : "real tiles"}) at ${BASE}`);
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("  page error:", e.message));

console.log("1) online, old look");
let s = await open3D(page, "&winter3d=off");
await page.screenshot({ path: path.join(OUT, "before.png") });
check(s.tilesLoaded && /arcgisonline/.test(s.satUrl), "old 3D view loads (plain satellite)");

console.log("2) online, winter look");
s = await open3D(page, "");
await page.screenshot({ path: path.join(OUT, "after.png") });
check(s.tilesLoaded, "winter 3D tiles load");
check(/^skisnow:/.test(s.satUrl) && s.hasHillshade, "snow imagery + hillshade are in the style");
check(s.trees && s.trees.trees > 500, `trees planted on the phone side (${s.trees && s.trees.trees} trees, ${s.trees && s.trees.tiles} tiles, ${s.trees && s.trees.ms} ms)`);

console.log("3) online, Save for offline");
await page.click("#btnSave3d");
await page.waitForFunction(() => /Saved for offline|Only partly saved/.test(document.getElementById("banner").textContent), null, { timeout: 180000 });
const saveMsg = await page.evaluate(() => document.getElementById("banner").textContent);
check(/Saved for offline/.test(saveMsg), "offline pack finished: " + saveMsg.replace(/\s+/g, " ").slice(0, 80));

console.log("4) OFFLINE, reload and open 3D");
offline = true; await ctx.setOffline(true); net.failed = 0;
const p2 = await ctx.newPage();
p2.on("pageerror", (e) => console.log("  page error:", e.message));
s = await open3D(p2, "");
await p2.screenshot({ path: path.join(OUT, "offline.png") });
check(s.online === false, "browser really is offline");
check(s.tilesLoaded, "3D terrain + snow imagery load from the cache" + (s.notLoaded.length ? " (still waiting on: " + s.notLoaded.join(", ") + ")" : ""));
check(s.trees && s.trees.trees > 500, `trees still drawn offline (${s.trees && s.trees.trees})`);
check(net.failed === 0, `no imagery/elevation tile missing from the cache (${net.failed} failed)`);

await browser.close(); server.close();
const bad = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - bad}/${results.length} checks passed. Screenshots in ${OUT}`);
process.exit(bad ? 1 : 0);
