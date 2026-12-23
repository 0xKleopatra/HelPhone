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
    const keys = await tileCache.keys();
    for (const k of keys.slice(0, Math.min(10, keys.length))) {
      await tileCache.delete(k);
    }
  }
}

async function safeCachePut(cache, request, response, tier = "frequent") {
  try {
    const blob = await response.clone().blob();
    const url = typeof request === "string" ? request : request.url;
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
                await safeCachePut(cache, request, networkResponse.clone(), "frequent");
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
