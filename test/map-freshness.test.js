/**
 * ISP-019 (#688): disaster-zone map freshness.
 *
 * Run: npx vitest run test/map-freshness.test.js
 */
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  CACHED_AT_HEADER,
  INCIDENT_STALE_AFTER_MS,
  ROAD_NETWORK_MANIFEST_PATH,
  TILE_MAX_AGE_MS,
  bboxesIntersect,
  cachedAtOf,
  classifyFreshness,
  currentRoadNetwork,
  formatAge,
  loadIncidentZones,
  mapFreshnessSnapshot,
  normalizeIncidentZones,
  parseRoadNetworkManifest,
  parseTileUrl,
  planTileTrim,
  purgeSupersededRoadNetworks,
  refreshIncidentArea,
  roadNetworkCacheName,
  saveIncidentZones,
  stampCachedAt,
  tileBbox,
  tileZones,
  trimTileCache,
} from "../src/lib/mapFreshness.js";
import { loadRoadNetworkWithVersion } from "../src/lib/routing.ts";

// ─── In-memory CacheStorage (same surface the service worker uses) ──────────
class FakeCache {
  constructor() {
    this.map = new Map();
  }
  key(req) {
    return typeof req === "string" ? new URL(req, "https://app.test").href : req.url;
  }
  async match(req) {
    const res = this.map.get(this.key(req));
    return res ? res.clone() : undefined;
  }
  async put(req, res) {
    this.map.set(this.key(req), res.clone());
  }
  async delete(req) {
    return this.map.delete(this.key(req));
  }
  async keys() {
    return [...this.map.keys()].map((url) => new Request(url));
  }
}
class FakeCacheStorage {
  constructor() {
    this.caches = new Map();
  }
  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache());
    return this.caches.get(name);
  }
  async keys() {
    return [...this.caches.keys()];
  }
  async delete(name) {
    return this.caches.delete(name);
  }
}

const NOW = Date.UTC(2026, 11, 21, 12);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TILES = "tiles-v1";

// Incident zone around the fixture area (lng 2.29–2.33, lat 48.85–48.87).
const ZONE = { id: "flood-1", bbox: [2.29, 48.85, 2.33, 48.87], version: 3 };

/** Slippy tile containing (lng, lat) at zoom z. */
function tileFor(lng, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const rad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { z, x, y };
}
const tileUrl = ({ z, x, y }, ext = "vector.pbf") => `https://api.mapbox.com/v4/mapbox.mapbox-streets-v8/${z}/${x}/${y}.${ext}`;
const incidentTile = (i = 0) => tileUrl({ ...tileFor(2.31, 48.86, 15), x: tileFor(2.31, 48.86, 15).x + (i % 2) });
const suburbTile = (i) => tileUrl({ z: 15, x: 16000 + i, y: 11000 });

async function putTile(cache, url, cachedAt, body = "tile") {
  await cache.put(url, await stampCachedAt(new Response(body, { status: 200, headers: { "content-type": "application/x-protobuf" } }), cachedAt));
}

describe("tile geometry (#688)", () => {
  it("parses Mapbox raster and vector tile URLs and rejects others", () => {
    expect(parseTileUrl("https://api.mapbox.com/v4/mapbox.satellite/12/2074/1409@2x.png")).toEqual({ z: 12, x: 2074, y: 1409 });
    expect(parseTileUrl("https://a.tiles.mapbox.com/v4/mapbox.streets/15/16597/11273.vector.pbf")).toEqual({ z: 15, x: 16597, y: 11273 });
    expect(parseTileUrl("https://api.mapbox.com/styles/v1/kl0ren/style")).toBeNull();
    expect(parseTileUrl("https://api.mapbox.com/v4/x/3/9/0.png")).toBeNull(); // x out of range at z3
    expect(parseTileUrl("not a url")).toBeNull();
  });

  it("maps tiles to bounding boxes and zones", () => {
    const bbox = tileBbox(tileFor(2.31, 48.86, 15));
    expect(bbox[0]).toBeLessThan(2.31);
    expect(bbox[2]).toBeGreaterThan(2.31);
    expect(bboxesIntersect(bbox, ZONE.bbox)).toBe(true);
    expect(tileZones(incidentTile(), [ZONE])).toEqual(["flood-1"]);
    expect(tileZones(suburbTile(1), [ZONE])).toEqual([]);
  });

  it("drops malformed zones", () => {
    expect(
      normalizeIncidentZones([ZONE, { id: "x", bbox: [10, 10, 5, 5] }, { id: "", bbox: ZONE.bbox }, { bbox: ZONE.bbox }, null]),
    ).toEqual([{ id: "flood-1", bbox: ZONE.bbox, version: 3, updatedAt: null }]);
  });
});

describe("age (#688)", () => {
  it("stamps responses and reads the stamp back", async () => {
    const stamped = await stampCachedAt(new Response("x", { status: 200, headers: { "content-type": "image/png" } }), NOW);
    expect(stamped.headers.get(CACHED_AT_HEADER)).toBe(String(NOW));
    expect(stamped.headers.get("content-type")).toBe("image/png");
    expect(cachedAtOf(stamped)).toBe(NOW);
    expect(cachedAtOf(new Response("x"))).toBeNull();
  });

  it("flags a 29-day-old tile inside an active zone as stale, never as fresh", () => {
    expect(classifyFreshness(NOW - 29 * DAY, { now: NOW, inIncidentZone: true }).state).toBe("stale");
    expect(classifyFreshness(NOW - INCIDENT_STALE_AFTER_MS - 1, { now: NOW, inIncidentZone: true }).state).toBe("stale");
    expect(classifyFreshness(NOW - 2 * HOUR, { now: NOW, inIncidentZone: true }).state).toBe("fresh");
    expect(classifyFreshness(NOW - 29 * DAY, { now: NOW }).state).toBe("aging");
    expect(classifyFreshness(null, { now: NOW }).state).toBe("unknown");
    expect(formatAge(2 * HOUR)).toBe("2h");
    expect(formatAge(29 * DAY)).toBe("29d");
    expect(formatAge(5 * 60_000)).toBe("5m");
  });
});

describe("retention: incident tiles survive suburb panning (#688)", () => {
  it("evicts suburb tiles first at 2x entry pressure and never an incident tile", () => {
    const max = 50;
    const entries = [
      // Incident tiles cached first, so plain LRU/insertion order would evict them first.
      ...Array.from({ length: 10 }, (_, i) => ({ url: incidentTile(i), cachedAt: NOW - 20 * DAY })),
      ...Array.from({ length: 2 * max }, (_, i) => ({ url: suburbTile(i), cachedAt: NOW - HOUR + i })),
    ];
    const plan = planTileTrim(entries, { zones: [ZONE], now: NOW, maxEntries: max });
    expect(plan.remove.some((url) => tileZones(url, [ZONE]).length > 0)).toBe(false);
    expect(plan.remove).toHaveLength(max);
    // The oldest suburb tiles go first.
    expect(plan.remove[0]).toBe(suburbTile(0));
    expect(plan.pinned).toBeGreaterThan(0);
  });

  it("removes expired and un-stamped tiles outside zones", () => {
    const plan = planTileTrim(
      [
        { url: suburbTile(1), cachedAt: NOW - TILE_MAX_AGE_MS - 1 },
        { url: suburbTile(2), cachedAt: null },
        { url: suburbTile(3), cachedAt: NOW },
        { url: incidentTile(), cachedAt: NOW - 60 * DAY },
      ],
      { zones: [ZONE], now: NOW },
    );
    expect(plan.remove.sort()).toEqual([suburbTile(1), suburbTile(2)].sort());
  });

  it("frees extra unpinned entries under quota pressure", () => {
    const plan = planTileTrim(
      Array.from({ length: 5 }, (_, i) => ({ url: suburbTile(i), cachedAt: NOW - i })),
      { now: NOW, extraToFree: 3 },
    );
    expect(plan.remove).toHaveLength(3);
  });

  it("trims a real cache in place", async () => {
    const storage = new FakeCacheStorage();
    const cache = await storage.open(TILES);
    await putTile(cache, incidentTile(), NOW - 40 * DAY);
    for (let i = 0; i < 6; i++) await putTile(cache, suburbTile(i), NOW - i * HOUR);
    const plan = await trimTileCache(cache, [ZONE], { now: NOW, maxEntries: 3 });
    const left = (await cache.keys()).map((r) => r.url);
    expect(plan.remove).toHaveLength(3);
    expect(left).toContain(incidentTile());
    expect(left).toHaveLength(4);
  });
});

describe("incident zones and refresh (#688)", () => {
  let storage;
  beforeEach(async () => {
    storage = new FakeCacheStorage();
    await saveIncidentZones(storage, [ZONE]);
  });

  it("persists zones in the meta cache (survives a SW restart)", async () => {
    expect(await loadIncidentZones(storage)).toEqual([{ ...ZONE, updatedAt: null }]);
  });

  it("refreshes only the incident bbox, bypassing HTTP caches", async () => {
    const cache = await storage.open(TILES);
    await putTile(cache, incidentTile(0), NOW - 29 * DAY, "old");
    await putTile(cache, incidentTile(1), NOW - 29 * DAY, "old");
    await putTile(cache, suburbTile(1), NOW - 29 * DAY, "old");
    const fetchImpl = vi.fn(async () => new Response("new-tile-bytes", { status: 200 }));

    const result = await refreshIncidentArea(storage, { tileCacheName: TILES, zoneId: "flood-1", fetchImpl, now: () => NOW });
    expect(result).toMatchObject({ refreshed: 2, failed: 0, found: true, bytes: 28 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([, init]) => init.cache === "no-store")).toBe(true);
    expect(cachedAtOf(await cache.match(incidentTile(0)))).toBe(NOW);
    expect(cachedAtOf(await cache.match(suburbTile(1)))).toBe(NOW - 29 * DAY);
  });

  it("keeps serving the cached tile when the refresh fails (offline survival)", async () => {
    const cache = await storage.open(TILES);
    await putTile(cache, incidentTile(0), NOW - 29 * DAY, "old");
    const result = await refreshIncidentArea(storage, {
      tileCacheName: TILES,
      zoneId: "flood-1",
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(result).toMatchObject({ refreshed: 0, failed: 1 });
    expect(await (await cache.match(incidentTile(0))).text()).toBe("old");
  });

  it("bounds a refresh to maxTiles", async () => {
    const cache = await storage.open(TILES);
    await putTile(cache, incidentTile(0), NOW);
    await putTile(cache, incidentTile(1), NOW);
    const result = await refreshIncidentArea(storage, { tileCacheName: TILES, zoneId: "flood-1", fetchImpl: async () => new Response("x"), maxTiles: 1 });
    expect(result).toMatchObject({ refreshed: 1, skipped: 1 });
  });

  it("reports an unknown zone without fetching", async () => {
    const fetchImpl = vi.fn();
    expect(await refreshIncidentArea(storage, { tileCacheName: TILES, zoneId: "nope", fetchImpl })).toMatchObject({ found: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("snapshots per-layer freshness for the map badge", async () => {
    const cache = await storage.open(TILES);
    await putTile(cache, incidentTile(0), NOW - 29 * DAY);
    await putTile(cache, suburbTile(1), NOW - 2 * HOUR);
    const roads = await storage.open(roadNetworkCacheName(42));
    await roads.put("/data/road-network.v42.json", await stampCachedAt(new Response("{}"), NOW - HOUR));

    const snap = await mapFreshnessSnapshot(storage, { tileCacheName: TILES, now: NOW });
    expect(snap.tiles).toMatchObject({ incidentTiles: 1, incidentState: "stale", incidentOldestAgeMs: 29 * DAY });
    expect(snap.roadNetwork).toEqual({ version: 42, cachedAt: NOW - HOUR });
    expect(snap.zones).toEqual([{ id: "flood-1", version: 3 }]);
  });
});

describe("versioned road network (#688)", () => {
  it("validates manifests and refuses mismatched file names", () => {
    expect(parseRoadNetworkManifest({ version: 2, file: "/data/road-network.v2.json" })).toMatchObject({ version: 2 });
    expect(parseRoadNetworkManifest({ version: 2, file: "/data/road-network.v1.json" })).toBeNull();
    expect(parseRoadNetworkManifest({ version: 2, file: "https://evil.test/road-network.v2.json" })).toBeNull();
    expect(parseRoadNetworkManifest({ version: 0, file: "/data/road-network.v0.json" })).toBeNull();
  });

  it("purges only superseded versions, and only once the new one is cached", async () => {
    const storage = new FakeCacheStorage();
    const v1 = await storage.open(roadNetworkCacheName(1));
    await v1.put("/data/road-network.v1.json", new Response("{}"));
    expect(await purgeSupersededRoadNetworks(storage, 2)).toEqual([]); // v2 not cached yet: keep v1
    const v2 = await storage.open(roadNetworkCacheName(2));
    await v2.put("/data/road-network.v2.json", new Response("{}"));
    await storage.open("tiles-v1");
    expect(await purgeSupersededRoadNetworks(storage, 2)).toEqual(["road-network-v1"]);
    expect((await storage.keys()).sort()).toEqual(["road-network-v2", "tiles-v1"]);
    expect((await currentRoadNetwork(storage)).version).toBe(2);
  });
});

describe("disaster propagation: a published closure reaches the router (#688)", () => {
  // v1: bridge edge 1→3 open (cost 1); v2: the same graph with the bridge closed.
  const graph = (bridgeOpen) => ({
    format: "helphone-csr-v1",
    nodeCount: 4,
    offsets: bridgeOpen ? [0, 2, 3, 4, 4] : [0, 2, 2, 3, 3],
    targets: bridgeOpen ? [1, 2, 3, 3] : [1, 2, 3],
    weights: bridgeOpen ? [1, 5, 1, 5] : [1, 5, 5],
  });
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  function serve(manifestVersion) {
    globalThis.fetch = vi.fn(async (url) => {
      const path = String(url);
      if (path === ROAD_NETWORK_MANIFEST_PATH) {
        return new Response(JSON.stringify({ version: manifestVersion, file: `/data/road-network.v${manifestVersion}.json` }));
      }
      if (path === "/data/road-network.v1.json") return new Response(JSON.stringify(graph(true)));
      if (path === "/data/road-network.v2.json") return new Response(JSON.stringify(graph(false)));
      return new Response("not found", { status: 404 });
    });
  }

  it("routes around the closed bridge once v2 is published, with no stale same-URL bytes", async () => {
    const { dijkstra } = await import("../src/lib/routing.ts");
    serve(1);
    const before = await loadRoadNetworkWithVersion();
    expect(before.version).toBe(1);
    expect(dijkstra(before.graph, 0, 3).path).toEqual([0, 1, 3]); // across the bridge

    serve(2);
    const after = await loadRoadNetworkWithVersion();
    expect(after.version).toBe(2);
    expect(dijkstra(after.graph, 0, 3).path).toEqual([0, 2, 3]); // closure honored
    // The versioned file is requested by its own URL, never the legacy one.
    expect(globalThis.fetch.mock.calls.map(([u]) => String(u))).not.toContain("/data/road-network.json");
  });

  it("falls back to the legacy file when no manifest is published", async () => {
    globalThis.fetch = vi.fn(async (url) =>
      String(url) === "/data/road-network.json" ? new Response(JSON.stringify(graph(true))) : new Response("", { status: 404 }),
    );
    const loaded = await loadRoadNetworkWithVersion();
    expect(loaded.version).toBeNull();
    expect(loaded.graph.nodeCount).toBe(4);
  });
});
