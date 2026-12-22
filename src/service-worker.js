import { cleanupOutdatedCaches, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, StaleWhileRevalidate } from "workbox-strategies";
import { ExpirationPlugin } from "workbox-expiration";
import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { createPartialResponse } from "workbox-range-requests";
import { AssetManager } from "./lib/assetManager.ts";
import { TILE_CACHE_PREFIX as OFFLINE_TILE_CACHE_PREFIX, createOfflineTileHandler } from "./lib/offlineTileHandler.js";
import { TRUSTED_TILE_KEYS } from "./lib/tileTrust.js";
// #898: Cache poisoning defenses
import { isOpaqueResponse, verifyCachedResponse } from "./lib/cacheIntegrity.ts";
import { quarantineResponse, getQuarantineStats } from "./lib/cacheQuarantine.ts";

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

// ADR-020: a 503 Overloaded (or X-Overloaded: 1) from dispatch switches clients
// to bounded polling. The SW only broadcasts on state transitions so a surge of
// 503s cannot itself become a message storm.
let dispatchDegraded = false;
const DISPATCH_POLL_CEILING_MS = 5_000;

async function notifyDispatchOverload(response) {
  if (dispatchDegraded) return;
  dispatchDegraded = true;
  const hinted = Number(response?.headers?.get?.("Retry-After") || "5") * 1000;
  const retryAfterMs = Number.isFinite(hinted) ? Math.min(hinted, DISPATCH_POLL_CEILING_MS) : DISPATCH_POLL_CEILING_MS;
  await postToAllClients({
    type: "DISPATCH_OVERLOADED",
    degraded: true,
    retryAfterMs,
    at: Date.now(),
  });
}

async function notifyDispatchRecovered() {
  if (!dispatchDegraded) return;
  dispatchDegraded = false;
  await postToAllClients({ type: "DISPATCH_RECOVERED", degraded: false, at: Date.now() });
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

    if (
      request.url.endsWith(".wasm") ||
      request.url.endsWith(".mp4") ||
      request.url.endsWith(".webm") ||
      request.url.endsWith(".json")
    ) {
      const tier = request.url.endsWith(".json") ? "ephemeral" : "critical";
      event.respondWith(
        caches.match(request).then((response) => {
          return (
            response ||
            fetch(request).then((response) => {
              const responseClone = response.clone();
              caches.open(CACHE_NAME).then((cache) => {
                void safeCachePut(cache, request, responseClone, tier);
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
