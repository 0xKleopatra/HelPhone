import { cleanupOutdatedCaches, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, StaleWhileRevalidate } from "workbox-strategies";
import { ExpirationPlugin } from "workbox-expiration";
import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { createPartialResponse } from "workbox-range-requests";
import { AssetManager } from "./lib/assetManager.ts";
import { TILE_CACHE_PREFIX as OFFLINE_TILE_CACHE_PREFIX, createOfflineTileHandler } from "./lib/offlineTileHandler.js";
import { TRUSTED_TILE_KEYS } from "./lib/tileTrust.js";
import {
  WASM_CACHE_MAX_ENTRIES,
  WASM_CACHE_NAME,
  WASM_SCHEMA_VERSION,
  normalizeHash,
  isJsonUrl,
  isWasmUrl,
  wasmCacheKey,
  staleWasmEntries,
} from "./lib/wasmCachePolicy.js";

cleanupOutdatedCaches();

const assetManager = new AssetManager();

async function postToAllClients(message) {
  try {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of clients) c.postMessage(message);
  } catch {
    // ignore client broadcast errors
  }
}

// #896: signed, integrity-checked off-grid map tile bundles.
const offlineTiles = createOfflineTileHandler({
  cacheStorage: caches,
  fetchImpl: (input, init) => fetch(input, init),
  trustedKeys: TRUSTED_TILE_KEYS,
  notify: (message) => postToAllClients(message),
  origin: self.location.origin,
});

const manifest = self.__WB_MANIFEST || [];
precacheAndRoute(manifest);

const CACHE_NAME = "helphone-v1";
const TILES_CACHE_VERSION = "v1";
const TILES_CACHE_NAME = `tiles-${TILES_CACHE_VERSION}`;
const ALLOWED_TILE_MIMES = [
  "application/x-protobuf",
  "application/vnd.mapbox-vector-tile",
  "application/octet-stream",
  "image/png",
  "image/webp",
  "image/jpeg",
];

async function notifyQuotaPressure(stats) {
  try {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of clients) {
      c.postMessage({ type: "QUOTA_PRESSURE", stats, degraded: Boolean(stats?.pressured) });
    }
  } catch {
    // ignore client broadcast errors
  }
}

async function sha256Bytes(buffer) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function trimAssetCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    for (const key of keys.slice(0, keys.length - maxEntries)) await cache.delete(key);
  } catch {
    // best-effort eviction
  }
}

/**
 * Versioned WASM/JSON handling. WASM bytes are cached under a key carrying
 * their content hash and schema version; stale entries for the same path are
 * purged when a new build is stored, so an updated service worker delivers
 * the new WASM on the next reload instead of pinning an old artifact.
 */
async function handleVersionedAssetRequest(request, url) {
  const cache = await caches.open(WASM_CACHE_NAME);
  const schemaVersion = Number(url.searchParams.get("sv")) || WASM_SCHEMA_VERSION;
  const forceNetwork = request.cache === "no-store";

  if (isJsonUrl(request.url)) {
    if (forceNetwork) return fetch(request);
    const key = wasmCacheKey(request.url, { schemaVersion });
    try {
      const network = await fetch(request);
      if (network && network.ok) {
        await cache.put(new Request(key), network.clone());
        await trimAssetCache(cache, WASM_CACHE_MAX_ENTRIES);
      }
      return network;
    } catch (err) {
      const cached = await cache.match(new Request(key));
      if (cached) return cached;
      throw err;
    }
  }

  const requestedHash = normalizeHash(url.searchParams.get("v"));
  const requestedKey = wasmCacheKey(request.url, { hash: requestedHash, schemaVersion });
  if (requestedHash && !forceNetwork) {
    const cached = await cache.match(new Request(requestedKey));
    if (cached) return cached;
  }

  try {
    const network = await fetch(request);
    if (!network || !network.ok) return network;
    let actualHash = null;
    try {
      actualHash = await sha256Bytes(await network.clone().arrayBuffer());
    } catch {
      actualHash = requestedHash;
    }
    if (requestedHash && actualHash && actualHash !== requestedHash) {
      // A stale/mismatched WASM body must never be stored or silently used.
      return new Response("WASM integrity mismatch", {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }
    const hash = requestedHash || actualHash;
    if (hash) {
      const key = wasmCacheKey(request.url, { hash, schemaVersion });
      const keys = await cache.keys();
      const stale = staleWasmEntries(keys, key);
      await Promise.all(stale.map((entry) => cache.delete(entry)));
      const unversioned = keys.filter((entry) => {
        try {
          const u = new URL(entry.url);
          return u.pathname === url.pathname && !u.searchParams.get("v");
        } catch {
          return false;
        }
      });
      await Promise.all(unversioned.map((entry) => cache.delete(entry)));
      await cache.put(new Request(key), network.clone());
      await trimAssetCache(cache, WASM_CACHE_MAX_ENTRIES);
    }
    return network;
  } catch (err) {
    const keys = await cache.keys();
    const candidates = keys.filter((entry) => {
      try {
        return new URL(entry.url).pathname === url.pathname;
      } catch {
        return false;
      }
    });
    if (requestedHash) {
      const exact = candidates.find((entry) => new URL(entry.url).searchParams.get("v") === requestedHash);
      if (exact) return cache.match(exact);
    }
    const compatible = candidates.find(
      (entry) => (new URL(entry.url).searchParams.get("sv") || String(WASM_SCHEMA_VERSION)) === String(schemaVersion),
    );
    if (compatible) {
      const cached = await cache.match(compatible);
      if (cached) return cached;
    }
    throw err;
  }
}

async function evictTileOrEphemeralCaches() {
  await assetManager.evictUnderPressure();
  const tileCache = await caches.open(TILES_CACHE_NAME).catch(() => null);
  if (tileCache) {
    // ISP-019: free expired / least-recent tiles OUTSIDE incident zones. The
    // old trim dropped the first 10 keys in insertion order, which could be
    // the active incident's tiles.
    const zones = await loadIncidentZones(caches);
    await trimTileCache(tileCache, zones, { extraToFree: 10 });
  }
}

// ISP-019: keep the tile cache within budget without evicting incident-zone
// tiles. Runs at most once a minute, after a tile is stored.
let lastTileTrimAt = 0;
async function maybeTrimTiles(cache) {
  const now = Date.now();
  if (now - lastTileTrimAt < 60_000) return;
  lastTileTrimAt = now;
  const count = (await cache.keys()).length;
  if (count <= TILE_MAX_ENTRIES) return;
  await trimTileCache(cache, await loadIncidentZones(caches));
}

async function broadcastMapFreshness() {
  try {
    const snapshot = await mapFreshnessSnapshot(caches, { tileCacheName: TILES_CACHE_NAME });
    await postToAllClients({ type: "MAP_FRESHNESS", snapshot });
  } catch {
    // freshness reporting must never break the fetch path
  }
}

const tileResponseAcceptable = (res) => {
  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const contentLength = parseInt(res.headers.get("content-length") || "0", 10);
  return (
    (ALLOWED_TILE_MIMES.includes(contentType) || contentType.includes("protobuf") || contentType.includes("vector-tile")) &&
    contentLength <= 1024 * 1024
  );
};

// ISP-019: the road network is versioned. The manifest is network-first; each
// version lives in its own cache, so an old cache key never answers for a new
// version, and superseded versions are purged only after the new one is held.
async function fetchRoadNetworkManifest(request) {
  const meta = await caches.open(MAP_META_CACHE);
  try {
    const res = await fetch(request, { cache: "no-store" });
    if (res.ok) {
      await meta.put(ROAD_NETWORK_MANIFEST_PATH, await stampCachedAt(res.clone()));
      return res;
    }
    return (await meta.match(ROAD_NETWORK_MANIFEST_PATH)) || res;
  } catch {
    const cached = await meta.match(ROAD_NETWORK_MANIFEST_PATH);
    if (cached) return cached;
    throw new TypeError("road network manifest unavailable offline");
  }
}

async function fetchVersionedRoadNetwork(request, pathname) {
  const version = versionOfRoadNetworkPath(pathname);
  const cache = await caches.open(roadNetworkCacheName(version));
  const cached = await cache.match(pathname);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok) {
    await cache.put(pathname, await stampCachedAt(res.clone()));
    const purged = await purgeSupersededRoadNetworks(caches, version);
    if (purged.length) void broadcastMapFreshness();
  }
  return res;
}

/** Network-first with cache fallback, for data that must not go stale forever. */
async function networkFirstData(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(request);
    if (res.ok) await cache.put(request, await stampCachedAt(res.clone()));
    return res;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw new TypeError("offline and not cached");
  }
}

/** ISP-019: a disaster update moves clients to the newest graph and refreshes zone tiles. */
async function applyDisasterUpdate(data) {
  const previous = await loadIncidentZones(caches);
  const zones = Array.isArray(data.zones) ? await saveIncidentZones(caches, data.zones) : previous;
  const changed = zones.filter((zone) => {
    const before = previous.find((p) => p.id === zone.id);
    return !before || before.version !== zone.version || data.refreshAll === true;
  });
  for (const zone of changed) {
    const result = await refreshIncidentArea(caches, {
      tileCacheName: TILES_CACHE_NAME,
      zoneId: zone.id,
      fetchImpl: (input, init) => fetch(input, init),
      accept: tileResponseAcceptable,
    });
    await postToAllClients({ type: "INCIDENT_AREA_REFRESHED", ...result });
  }
  try {
    const manifestRes = await fetchRoadNetworkManifest(new Request(ROAD_NETWORK_MANIFEST_PATH));
    const manifest = parseRoadNetworkManifest(await manifestRes.json());
    if (manifest) await fetchVersionedRoadNetwork(new Request(manifest.file), manifest.file);
  } catch {
    // offline: keep routing on the cached version; the badge shows its age
  }
  await broadcastMapFreshness();
}

async function safeCachePut(cache, request, response, tier = "frequent", integrity = null) {
  try {
    const url = typeof request === "string" ? request : request.url;

    // #898: Reject opaque responses (cannot verify content)
    if (isOpaqueResponse(response)) {
      await quarantineResponse(url, "opaque-response");
      return;
    }

    // #898: Verify integrity if provided
    if (integrity) {
      const verified = await verifyCachedResponse(response, integrity);
      if (!verified.valid) {
        await quarantineResponse(url, verified.reason || "hash-mismatch");
        return;
      }
    }

    const blob = await response.clone().blob();
    const priority = tier === "critical" ? 0 : tier === "frequent" ? 1 : 2;
    await assetManager.cacheAsset(
      { url, size: blob.size, type: tier, hash: "", priority },
      blob,
    );
    await cache.put(request, response);
  } catch (err) {
    if (err && (err.name === "QuotaExceededError" || /quota/i.test(String(err.message)))) {
      await evictTileOrEphemeralCaches();
      const stats = await assetManager.getStatsPublic();
      await notifyQuotaPressure(stats);
      if (tier === "critical") {
        try {
          await cache.put(request, response);
        } catch {
          // Critical asset still held in AssetManager persistent tier
        }
      }
    } else {
      // Other errors: log and potentially quarantine
      const url = typeof request === "string" ? request : request.url;
      await quarantineResponse(url, "cache-put-failed");
    }
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // ISP-046: Precache critical locale files for offline i18n support
      // Ensures Arabic Help form renders offline without suspense hang
      return cache.addAll([
        '/locales/en/common.json',
        '/locales/en/help.json',
        '/locales/ar/common.json',
        '/locales/ar/help.json',
      ]).then(() => {
        self.skipWaiting();
      });
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (
            cacheName !== CACHE_NAME &&
            cacheName !== WASM_CACHE_NAME &&
            cacheName !== "helphone-zk-assets-v1" &&
            cacheName !== TILES_CACHE_NAME &&
            // Offline routing tiles (#893) are versioned and verified by the
            // app; a service worker update must not wipe them.
            !cacheName.startsWith("helphone-routing-tiles-") &&
            // ISP-019: versioned road network + map freshness metadata.
            !cacheName.startsWith(ROAD_NETWORK_CACHE_PREFIX) &&
            cacheName !== MAP_META_CACHE &&
            // Offline map tile bundles (#896) manage their own versions.
            !cacheName.startsWith(OFFLINE_TILE_CACHE_PREFIX)
          ) {
            return caches.delete(cacheName);
          }
        }),
      );
    }).then(() => {
      self.clients.claim();
    })
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // #742: Skip caching for HMR and dev server requests to avoid stale-while-revalidate
  if (
    url.searchParams.has("t") || // Vite HMR timestamp query
    /\/@vite\//.test(url.pathname) || // Vite HMR module
    /\.hmr(?:\.json)?$/.test(url.pathname) // HMR manifest
  ) {
    return; // Let fetch proceed normally, don't cache
  }

  if (
    request.method === "GET" &&
    url.origin === self.location.origin &&
    /\/zk-assets\/aegis\.manifest\.json$/.test(url.pathname)
  ) {
    event.respondWith((async () => {
      const cache = await caches.open("helphone-zk-assets-v1");
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await safeCachePut(cache, request, response.clone(), "critical");
      return response;
    })());
    return;
  }

  if (
    request.method === "GET" &&
    url.origin === self.location.origin &&
    /\/zk-assets\/aegis\.chunk\d{4}$/.test(url.pathname)
  ) {
    event.respondWith((async () => {
      const cache = await caches.open("helphone-zk-assets-v1");
      const key = new Request(url.href, { method: "GET" });
      let full = await cache.match(key);
      if (!full) {
        full = await fetch(key);
        if (full.ok) await safeCachePut(cache, key, full.clone(), "critical");
      }
      if (!request.headers.has("range") || !full.ok) return full;
      try {
        return await createPartialResponse(request, full);
      } catch {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${full.headers.get("content-length") || 0}` } });
      }
    })());
    return;
  }

  if (
    request.method === "GET" &&
    url.origin === self.location.origin &&
    url.pathname.startsWith("/offline-tiles/") &&
    offlineTiles.parse(url.pathname)
  ) {
    event.respondWith(offlineTiles.handle(url.pathname).then((res) => res || fetch(request)));
    return;
  }

  if (request.method === "GET" && url.origin === self.location.origin) {
    if (url.pathname === ROAD_NETWORK_MANIFEST_PATH) {
      event.respondWith(fetchRoadNetworkManifest(request));
      return;
    }
    if (isVersionedRoadNetworkPath(url.pathname)) {
      event.respondWith(fetchVersionedRoadNetwork(request, url.pathname));
      return;
    }
    // ISP-019: the legacy graph and other /data JSON (zones, places) used to be
    // cache-first forever. Network-first keeps them current online and still
    // serves the cached copy offline.
    if (url.pathname === ROAD_NETWORK_LEGACY_PATH || /^\/data\/[^/]+\.json$/.test(url.pathname)) {
      event.respondWith(networkFirstData(request));
      return;
    }
  }

  if (url.pathname === "/") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const cache = caches.open(CACHE_NAME);
          cache.then((c) => c.put(request, response.clone()));
          return response;
        })
        .catch(() => {
          return caches.match(request).then((response) => {
            return response || caches.match("/");
          });
        }),
    );
    return;
  }

  if (request.method === "GET") {
    if (url.hostname.includes("mapbox.com")) {
      event.respondWith(
        (async () => {
          const cache = await caches.open(TILES_CACHE_NAME);
          const cachedResponse = await cache.match(request);

          const revalidatePromise = (async () => {
            try {
              const networkResponse = await fetch(request);
              // Strict integrity verification:
              // 1. Must be HTTP 200 (reject status 0 opaque responses and errors)
              if (!networkResponse || networkResponse.status !== 200) {
                return networkResponse;
              }

              // 2. Upstream revocation check
              const isRevoked = networkResponse.headers.get("x-tile-revoke");
              if (isRevoked === "true" || isRevoked === "1") {
                await cache.delete(request);
                const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
                clients.forEach((c) => c.postMessage({ type: "TILE_REVOKED", url: request.url }));
                return networkResponse;
              }

              // 3. MIME type check
              const contentType = (networkResponse.headers.get("content-type") || "")
                .split(";")[0]
                .trim()
                .toLowerCase();
              const isAllowedMime = ALLOWED_TILE_MIMES.some(
                (m) => contentType === m || contentType.includes("protobuf") || contentType.includes("vector-tile")
              );

              // 4. Size check: reject oversized > 1MB
              const contentLength = parseInt(networkResponse.headers.get("content-length") || "0", 10);
              const isOversized = contentLength > 1024 * 1024;

              if (isAllowedMime && !isOversized) {
                // ISP-019: stamp the time it was cached so its age is known.
                await safeCachePut(cache, request, await stampCachedAt(networkResponse.clone()), "frequent");
                await maybeTrimTiles(cache);
              } else {
                const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
                clients.forEach((c) =>
                  c.postMessage({
                    type: "TILE_ANOMALY",
                    payload: {
                      url: request.url,
                      contentType,
                      contentLength,
                      reason: isOversized ? "OVERSIZED" : "MIME_MISMATCH",
                    },
                  })
                );
              }
              return networkResponse;
            } catch (err) {
              if (cachedResponse) return cachedResponse;
              throw err;
            }
          })();

          if (cachedResponse) {
            event.waitUntil(revalidatePromise.catch(() => {}));
            return cachedResponse;
          }

          return revalidatePromise;
        })()
      );
      return;
    }

    if (isWasmUrl(request.url) || isJsonUrl(request.url)) {
      event.respondWith(handleVersionedAssetRequest(request, url));
      return;
    }

    if (
      request.url.endsWith(".mp4") ||
      request.url.endsWith(".webm")
    ) {
      event.respondWith(
        caches.match(request).then((response) => {
          return (
            response ||
            fetch(request).then((response) => {
              const responseClone = response.clone();
              caches.open(CACHE_NAME).then((cache) => {
                void safeCachePut(cache, request, responseClone, "critical");
              });
              return response;
            })
          );
        }),
      );
      return;
    }
  }

  // ADR-020: dispatch overload is a protocol signal, not an offline condition.
  // Never cache it; forward it to clients so they enter bounded polling mode.
  if (url.pathname.startsWith("/api/dispatch")) {
    event.respondWith(
      (async () => {
        const response = await fetch(request);
        if (response.status === 503 || response.headers.get("X-Overloaded") === "1") {
          await notifyDispatchOverload(response);
        } else {
          await notifyDispatchRecovered();
        }
        return response;
      })().catch(() => {
        return new Response(
          JSON.stringify({ message: "Offline", description: "You are currently offline." }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    return;
  }

  event.respondWith(
    fetch(request).catch(() => {
      return caches.match(request).then((response) => {
        return (
          response ||
          new Response(
            JSON.stringify({
              message: "Offline",
              description:
                "You are currently offline. Some features may not be available.",
            }),
            {
              status: 503,
              statusText: "Service Unavailable",
              headers: { "Content-Type": "application/json" },
            },
          )
        );
      });
    }),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};

  // ADR-020: clients that detect overload themselves tell the SW so every tab
  // converges on the same degraded state, then recover as one.
  if (data.type === "DISPATCH_OVERLOADED" || data.type === "DISPATCH_RECOVERED") {
    event.waitUntil(
      (async () => {
        if (data.type === "DISPATCH_OVERLOADED") {
          dispatchDegraded = true;
          await postToAllClients({
            type: "DISPATCH_OVERLOADED",
            degraded: true,
            retryAfterMs: data.retryAfterMs || DISPATCH_POLL_CEILING_MS,
            at: Date.now(),
          });
        } else {
          await notifyDispatchRecovered();
        }
      })(),
    );
    return;
  }

  // #896: package an incident zone's map tiles for offline use.
  if (data.type === "OFFLINE_TILES_INSTALL" && typeof data.zone === "string") {
    event.waitUntil(
      offlineTiles
        .install(data.zone, {
          onProgress: (p) => postToAllClients({ type: "OFFLINE_TILES_PROGRESS", zone: data.zone, ...p }),
        })
        .then((result) => postToAllClients({ type: "OFFLINE_TILES_INSTALLED", ...result }))
        .catch((err) => postToAllClients({ type: "OFFLINE_TILES_FAILED", zone: data.zone, message: err.message })),
    );
    return;
  }

  // ISP-019 (#688): incident zones pin their tiles and get targeted refreshes.
  if (data.type === "INCIDENT_ZONES_UPDATE" || data.type === "DISASTER_UPDATE") {
    event.waitUntil(applyDisasterUpdate(data));
    return;
  }

  if (data.type === "REFRESH_INCIDENT_AREA" && typeof data.zoneId === "string") {
    event.waitUntil(
      refreshIncidentArea(caches, {
        tileCacheName: TILES_CACHE_NAME,
        zoneId: data.zoneId,
        fetchImpl: (input, init) => fetch(input, init),
        accept: tileResponseAcceptable,
      })
        .then((result) => postToAllClients({ type: "INCIDENT_AREA_REFRESHED", ...result }))
        .then(() => broadcastMapFreshness())
        .catch((err) => postToAllClients({ type: "INCIDENT_AREA_REFRESH_FAILED", zoneId: data.zoneId, message: err.message })),
    );
    return;
  }

  if (data.type === "GET_MAP_FRESHNESS") {
    event.waitUntil(broadcastMapFreshness());
    return;
  }

  if (data.type === "GET_ASSET_STATS") {
    event.waitUntil(
      assetManager.getStatsPublic().then((stats) => {
        if (event.source && typeof event.source.postMessage === "function") {
          event.source.postMessage({ type: "ASSET_STATS", stats, degraded: Boolean(stats.pressured) });
        }
      }),
    );
    return;
  }

  // CRDT sync: forward the local state change to the backend sync endpoint,
  // delaying background sync if storage quota is under pressure.
  if (data.type === "CRDT_SYNC") {
    event.waitUntil(
      (async () => {
        const stats = await assetManager.getStatsPublic();
        if (stats.pressured) {
          await notifyQuotaPressure(stats);
          await new Promise((resolve) => setTimeout(resolve, stats.criticalPressured ? 5_000 : 1_500));
        }
        await fetch("/api/sync", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data.payload),
        });
      })(),
    );
  }

  // Contract update events and CRDT/state sync (issue #516): reflect the
  // message to every other open window client so a single leader's poll or
  // SSE result reaches all tabs without each tab owning a subscription.
  if (data.type === "CONTRACT_EVENT" || data.type === "CRDT_SYNC" || data.type === "STATE_SYNC") {
    event.waitUntil(
      self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .then((clients) => {
          return Promise.all(
            clients.map((client) => {
              if (client === event.source) return Promise.resolve();
              return client.postMessage({ ...data, source: data.source || "service-worker" });
            }),
          );
        })
        .catch(() => {}),
    );
  }

  if (data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }

  // ISP-092: Emergency purge for poisoned Mapbox vector tiles without wiping app-shell
  if (data.type === "PURGE_TILES") {
    event.waitUntil(
      caches
        .keys()
        .then((cacheNames) => {
          const tileCaches = cacheNames.filter(
            (name) =>
              name.startsWith("tiles-") ||
              name.includes("mapbox-tiles") ||
              name.includes("mapbox-api")
          );
          return Promise.all(tileCaches.map((name) => caches.delete(name)));
        })
        .then(() => {
          return self.clients.matchAll({ type: "window", includeUncontrolled: true });
        })
        .then((clients) => {
          for (const client of clients) {
            client.postMessage({ type: "TILES_PURGED", timestamp: Date.now() });
          }
        })
    );
  }

  // ISP-135/ISP-134: the SW can never hold a Serial port or NDEFReader, so
  // it only relays field intents (radio RX, NFC results, SOS) between
  // clients. TX always happens in a foreground page.
  if (event.data && event.data.type === "HELPHONE_RELAY") {
    event.waitUntil(
      self.clients
        .matchAll({ includeUncontrolled: true, type: "window" })
        .then((clientList) => {
          for (const client of clientList) {
            client.postMessage(event.data);
          }
        }),
    );
  }
});
