/**
 * ISP-019 (#688): disaster-aware freshness for offline map tiles and the road
 * network.
 *
 * The service worker (src/service-worker.js) used to serve `/data/road-network.json`
 * cache-first with no expiry (a graph published at the same URL never reached a
 * client that had it cached), kept map tiles with no record of their age, and
 * trimmed tiles under quota pressure by insertion order — so panning across a
 * staging area could evict the active incident's tiles while old tiles of a
 * quiet suburb survived. Nothing on screen said how old the map was.
 *
 * This module is the policy, kept free of Workbox and DOM so both the service
 * worker and tests use it:
 * - every cached tile carries `x-helphone-cached-at`, so its age is known;
 * - incident zones (bounding boxes) pin their tiles: trimming removes expired
 *   and least-recent tiles OUTSIDE incident zones first and never evicts a
 *   pinned tile to make room;
 * - the road network is versioned through a manifest; each version has its own
 *   cache, so an old cache key can never answer for a new version, and only
 *   superseded versions are purged;
 * - `refreshIncidentArea` revalidates only the cached tiles inside one zone.
 */

export const CACHED_AT_HEADER = "x-helphone-cached-at";

export const ROAD_NETWORK_MANIFEST_PATH = "/data/road-network.manifest.json";
export const ROAD_NETWORK_LEGACY_PATH = "/data/road-network.json";
export const ROAD_NETWORK_CACHE_PREFIX = "road-network-v";
export const MAP_META_CACHE = "helphone-map-meta-v1";
export const INCIDENT_ZONES_META_KEY = "/__helphone/incident-zones";

/** Tile cache budget (entries). Pinned incident tiles do not count against it. */
export const TILE_MAX_ENTRIES = 500;
/** Unpinned tiles older than this are trimmed first. */
export const TILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Inside an active incident zone, tiles older than this are flagged as possibly outdated. */
export const INCIDENT_STALE_AFTER_MS = 6 * 60 * 60 * 1000;
/** Outside incident zones, tiles older than this are "aging". */
export const BACKGROUND_STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** Upper bound on tiles revalidated per refresh, so a refresh stays bounded on metered links. */
export const REFRESH_MAX_TILES = 200;

// ─── Tile geometry ───────────────────────────────────────────────────────────

/**
 * Parses `z/x/y` from a Mapbox raster/vector tile URL
 * (`/v4/{tileset}/{z}/{x}/{y}[@2x].{ext}` or `/{z}/{x}/{y}.vector.pbf`).
 * Returns null for non-tile URLs (styles, sprites, geocoding).
 */
export function parseTileUrl(url) {
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/\/(\d{1,2})\/(\d+)\/(\d+)(?:@\dx)?(?:\.[a-z0-9.]+)?$/i);
  if (!match) return null;
  const [z, x, y] = match.slice(1).map(Number);
  const max = 2 ** z;
  if (z > 22 || x >= max || y >= max) return null;
  return { z, x, y };
}

const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const tile2lat = (y, z) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

/** Bounding box `[west, south, east, north]` of a slippy-map tile. */
export function tileBbox({ z, x, y }) {
  return [tile2lon(x, z), tile2lat(y + 1, z), tile2lon(x + 1, z), tile2lat(y, z)];
}

export function bboxesIntersect(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function isValidBbox(bbox) {
  return (
    Array.isArray(bbox) &&
    bbox.length === 4 &&
    bbox.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    bbox[0] >= -180 && bbox[2] <= 180 && bbox[1] >= -90 && bbox[3] <= 90 &&
    bbox[0] < bbox[2] && bbox[1] < bbox[3]
  );
}

/** Keeps only well-formed zones: `{ id, bbox, version?, updatedAt? }`. */
export function normalizeIncidentZones(zones) {
  if (!Array.isArray(zones)) return [];
  return zones
    .filter((zone) => zone && typeof zone.id === "string" && zone.id && isValidBbox(zone.bbox))
    .map((zone) => ({
      id: zone.id.slice(0, 128),
      bbox: zone.bbox.slice(),
      version: Number.isSafeInteger(zone.version) ? zone.version : 0,
      updatedAt: typeof zone.updatedAt === "string" ? zone.updatedAt : null,
    }));
}

/** The incident zone ids a tile URL falls in (empty for non-tile URLs). */
export function tileZones(url, zones) {
  const tile = parseTileUrl(url);
  if (!tile) return [];
  const bbox = tileBbox(tile);
  return zones.filter((zone) => bboxesIntersect(bbox, zone.bbox)).map((zone) => zone.id);
}

// ─── Age ─────────────────────────────────────────────────────────────────────

export function cachedAtOf(response) {
  const raw = response?.headers?.get?.(CACHED_AT_HEADER);
  const at = raw ? Number(raw) : NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
}

/** A copy of `response` stamped with the time it entered the cache. */
export async function stampCachedAt(response, now = Date.now()) {
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT_HEADER, String(now));
  const body = await response.clone().arrayBuffer();
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Freshness of one layer: `fresh`, `aging` (outside a zone, getting old),
 * `stale` (inside an active zone and older than INCIDENT_STALE_AFTER_MS), or
 * `unknown` (no timestamp — cached before ISP-019, treat as untrusted).
 */
export function classifyFreshness(cachedAt, { now = Date.now(), inIncidentZone = false } = {}) {
  if (cachedAt == null) return { state: "unknown", ageMs: null };
  const ageMs = Math.max(0, now - cachedAt);
  if (inIncidentZone) return { state: ageMs > INCIDENT_STALE_AFTER_MS ? "stale" : "fresh", ageMs };
  return { state: ageMs > BACKGROUND_STALE_AFTER_MS ? "aging" : "fresh", ageMs };
}

/** "2h", "3d", "45m" — compact age label for the map badge. */
export function formatAge(ageMs) {
  if (ageMs == null) return "?";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 0)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

// ─── Retention ───────────────────────────────────────────────────────────────

/**
 * Decides which tiles to delete. Entries: `{ url, cachedAt }`.
 *
 * Order of removal: unpinned tiles older than maxAgeMs, then unpinned tiles
 * oldest-first until the unpinned count fits `maxEntries`, then (only under
 * quota pressure, `extraToFree`) more unpinned tiles. Tiles inside an incident
 * zone are never selected: they are revalidated, not evicted.
 */
export function planTileTrim(entries, { zones = [], now = Date.now(), maxEntries = TILE_MAX_ENTRIES, maxAgeMs = TILE_MAX_AGE_MS, extraToFree = 0 } = {}) {
  const unpinned = [];
  let pinned = 0;
  for (const entry of entries) {
    if (tileZones(entry.url, zones).length > 0) pinned += 1;
    else unpinned.push(entry);
  }
  // Unknown age sorts as oldest: it predates timestamping.
  unpinned.sort((a, b) => (a.cachedAt ?? 0) - (b.cachedAt ?? 0));

  const remove = [];
  const keep = [];
  for (const entry of unpinned) {
    if (entry.cachedAt == null || now - entry.cachedAt > maxAgeMs) remove.push(entry.url);
    else keep.push(entry);
  }
  const overBudget = Math.max(0, keep.length - maxEntries) + Math.max(0, extraToFree - remove.length);
  for (const entry of keep.slice(0, overBudget)) remove.push(entry.url);
  return { remove, pinned, kept: entries.length - remove.length };
}

// ─── Cache operations (take a CacheStorage so tests can inject one) ──────────

export async function loadIncidentZones(cacheStorage) {
  try {
    const meta = await cacheStorage.open(MAP_META_CACHE);
    const res = await meta.match(INCIDENT_ZONES_META_KEY);
    return res ? normalizeIncidentZones(await res.json()) : [];
  } catch {
    return [];
  }
}

export async function saveIncidentZones(cacheStorage, zones) {
  const clean = normalizeIncidentZones(zones);
  const meta = await cacheStorage.open(MAP_META_CACHE);
  await meta.put(
    INCIDENT_ZONES_META_KEY,
    new Response(JSON.stringify(clean), { headers: { "content-type": "application/json" } }),
  );
  return clean;
}

async function listTileEntries(cache) {
  const requests = await cache.keys();
  const entries = [];
  for (const request of requests) {
    const res = await cache.match(request);
    entries.push({ url: request.url, cachedAt: cachedAtOf(res) });
  }
  return entries;
}

/** Applies `planTileTrim` to a tile cache. Returns the plan. */
export async function trimTileCache(cache, zones, options = {}) {
  const plan = planTileTrim(await listTileEntries(cache), { zones, ...options });
  for (const url of plan.remove) await cache.delete(url);
  return plan;
}

/**
 * Per-layer freshness snapshot for the map badge:
 * oldest tile inside any incident zone, oldest tile overall, road network
 * version, zone versions.
 */
export async function mapFreshnessSnapshot(cacheStorage, { tileCacheName, now = Date.now() } = {}) {
  const zones = await loadIncidentZones(cacheStorage);
  let incidentTiles = 0;
  let oldestIncident = null;
  let oldestAny = null;
  let unknownAge = 0;
  if (tileCacheName) {
    const cache = await cacheStorage.open(tileCacheName);
    for (const entry of await listTileEntries(cache)) {
      if (entry.cachedAt == null) {
        unknownAge += 1;
        continue;
      }
      if (oldestAny == null || entry.cachedAt < oldestAny) oldestAny = entry.cachedAt;
      if (tileZones(entry.url, zones).length > 0) {
        incidentTiles += 1;
        if (oldestIncident == null || entry.cachedAt < oldestIncident) oldestIncident = entry.cachedAt;
      }
    }
  }
  const roadNetwork = await currentRoadNetwork(cacheStorage);
  const incident = classifyFreshness(oldestIncident, { now, inIncidentZone: true });
  return {
    at: now,
    zones: zones.map(({ id, version }) => ({ id, version })),
    tiles: {
      incidentTiles,
      incidentOldestAgeMs: incident.ageMs,
      incidentState: incidentTiles ? incident.state : zones.length ? "missing" : "none",
      oldestAgeMs: oldestAny == null ? null : now - oldestAny,
      unknownAge,
    },
    roadNetwork,
  };
}

/**
 * Re-fetches, bypassing HTTP caches, every cached tile inside one incident
 * zone (at most REFRESH_MAX_TILES), replacing each only when the network
 * answered 200. Tiles outside the zone are not touched. Offline, nothing is
 * deleted: the cached copy keeps serving.
 */
export async function refreshIncidentArea(cacheStorage, { tileCacheName, zoneId, fetchImpl, now = () => Date.now(), maxTiles = REFRESH_MAX_TILES, accept = () => true }) {
  const zones = await loadIncidentZones(cacheStorage);
  const zone = zones.find((z) => z.id === zoneId);
  if (!zone) return { zoneId, refreshed: 0, failed: 0, skipped: 0, bytes: 0, found: false };
  const cache = await cacheStorage.open(tileCacheName);
  const inZone = (await cache.keys()).filter((req) => tileZones(req.url, [zone]).length > 0);
  let refreshed = 0;
  let failed = 0;
  let bytes = 0;
  for (const request of inZone.slice(0, maxTiles)) {
    try {
      const res = await fetchImpl(request.url, { cache: "no-store" });
      if (!res || res.status !== 200 || !accept(res)) {
        failed += 1;
        continue;
      }
      const stamped = await stampCachedAt(res, now());
      bytes += (await stamped.clone().arrayBuffer()).byteLength;
      await cache.put(request.url, stamped);
      refreshed += 1;
    } catch {
      failed += 1;
    }
  }
  return { zoneId, refreshed, failed, skipped: Math.max(0, inZone.length - maxTiles), bytes, found: true };
}

// ─── Road network versioning ─────────────────────────────────────────────────

export function roadNetworkCacheName(version) {
  return `${ROAD_NETWORK_CACHE_PREFIX}${version}`;
}

/** Validates a road-network manifest: `{ version, file, updatedAt? }`. */
export function parseRoadNetworkManifest(value) {
  if (!value || typeof value !== "object") return null;
  const { version, file } = value;
  if (!Number.isSafeInteger(version) || version < 1) return null;
  if (typeof file !== "string" || !/^\/data\/road-network\.v\d+\.(json|bin)$/.test(file)) return null;
  if (file !== `/data/road-network.v${version}.${file.endsWith(".bin") ? "bin" : "json"}`) return null;
  return { version, file, updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null };
}

export function isVersionedRoadNetworkPath(pathname) {
  return /^\/data\/road-network\.v\d+\.(json|bin)$/.test(pathname);
}

export function versionOfRoadNetworkPath(pathname) {
  const m = pathname.match(/^\/data\/road-network\.v(\d+)\./);
  return m ? Number(m[1]) : null;
}

/** The newest road-network version present in the cache, if any. */
export async function currentRoadNetwork(cacheStorage) {
  const names = await cacheStorage.keys();
  const versions = names
    .filter((n) => n.startsWith(ROAD_NETWORK_CACHE_PREFIX))
    .map((n) => Number(n.slice(ROAD_NETWORK_CACHE_PREFIX.length)))
    .filter(Number.isSafeInteger);
  if (!versions.length) return { version: null, cachedAt: null };
  const version = Math.max(...versions);
  const cache = await cacheStorage.open(roadNetworkCacheName(version));
  const [first] = await cache.keys();
  const res = first ? await cache.match(first) : null;
  return { version, cachedAt: cachedAtOf(res) };
}

/**
 * Deletes road-network caches older than `keepVersion` — only once that version
 * is itself cached, so an offline client never ends up with no graph at all.
 * Returns the purged cache names.
 */
export async function purgeSupersededRoadNetworks(cacheStorage, keepVersion) {
  const names = await cacheStorage.keys();
  const keepName = roadNetworkCacheName(keepVersion);
  if (!names.includes(keepName)) return [];
  const keepCache = await cacheStorage.open(keepName);
  if (!(await keepCache.keys()).length) return [];
  const purged = [];
  for (const name of names) {
    if (!name.startsWith(ROAD_NETWORK_CACHE_PREFIX)) continue;
    const v = Number(name.slice(ROAD_NETWORK_CACHE_PREFIX.length));
    if (Number.isSafeInteger(v) && v < keepVersion) {
      await cacheStorage.delete(name);
      purged.push(name);
    }
  }
  return purged;
}
