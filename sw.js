/* SkiDay service worker — offline-first app shell + cached map tiles */
const VERSION = "skiday-v30";
const SHELL = VERSION + "-shell";
const LIB   = VERSION + "-lib";
// Tiles keep a fixed cache name so an app update doesn't throw away a mountain you saved offline.
const TILES = "skiday-tiles";

// App shell: must work with zero signal once this has loaded online once.
const SHELL_FILES = [
  "./",
  "./index.html",
  "./winter3d.js",
  "./skistats.js",
  "./skimap.js",
  "./manifest.webmanifest",
  "./icon-180.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable.png"
];

// Third-party libs we want available offline (cached on first use too).
const LIB_FILES = [
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
  // MapLibre (3D view) is cached on first use, not preloaded — it's an optional mode.
];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await shell.addAll(SHELL_FILES);
    const lib = await caches.open(LIB);
    // best-effort: don't fail install if a CDN file can't be fetched right now
    await Promise.allSettled(LIB_FILES.map((u) =>
      fetch(u, { mode: "cors" }).then((r) => r.ok && lib.put(u, r.clone()))
    ));
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(VERSION) && k !== TILES).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isTile(url) {
  return /tile\.openstreetmap\.org/.test(url) || /\.tile\./.test(url) || /opensnowmap\.org/.test(url)
      || /elevation-tiles-prod\//.test(url)        // AWS Terrarium DEM (3D terrain)
      || /server\.arcgisonline\.com/.test(url);    // Esri World Imagery (3D satellite)
}
function isLib(url) {
  return url.indexOf("unpkg.com/leaflet") !== -1 || url.indexOf("unpkg.com/maplibre-gl") !== -1
      || url.indexOf("cdn.jsdelivr.net") !== -1
      || url.indexOf("fonts.googleapis.com") !== -1 || url.indexOf("fonts.gstatic.com") !== -1;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = req.url;

  // Map tiles: cache-first, then network; keep a rolling cache so already-seen
  // areas of the mountain still render with no signal. (Whole-region prefetch = later step.)
  if (isTile(url)) {
    e.respondWith((async () => {
      const cache = await caches.open(TILES);
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone());
        return res;
      } catch (_) {
        return hit || Response.error();
      }
    })());
    return;
  }

  // Leaflet lib: cache-first.
  if (isLib(url)) {
    e.respondWith((async () => {
      const cache = await caches.open(LIB);
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (_) {
        return hit || Response.error();
      }
    })());
    return;
  }

  // App shell / same-origin: cache-first, fall back to network, then to index.
  const sameOrigin = url.startsWith(self.location.origin);
  if (sameOrigin) {
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (_) {
        if (req.mode === "navigate") return (await cache.match("./index.html")) || Response.error();
        return Response.error();
      }
    })());
  }
});
