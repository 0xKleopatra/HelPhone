/**
 * ISP-019 (#688): page side of disaster-aware map freshness.
 *
 * - `syncDisasterUpdates` pulls active incident zones and the road-network
 *   version from `GET /api/events/map-freshness` and hands them to the service
 *   worker, which pins and refreshes those zones' tiles and moves routing to
 *   the newest graph version.
 * - `requestIncidentRefresh` asks the SW to revalidate one zone's tiles only.
 * - `describeMapFreshness` turns the SW's snapshot into the map badge text.
 */
import { formatAge } from "./mapFreshness.js";

function controller() {
  return typeof navigator !== "undefined" ? navigator.serviceWorker?.controller ?? null : null;
}

export async function syncDisasterUpdates({ fetchImpl = globalThis.fetch } = {}) {
  const sw = controller();
  if (!sw || typeof fetchImpl !== "function") return null;
  const res = await fetchImpl("/api/events/map-freshness", { cache: "no-store" });
  if (!res.ok) return null;
  const body = await res.json();
  sw.postMessage({
    type: "DISASTER_UPDATE",
    zones: Array.isArray(body.zones) ? body.zones : [],
    roadNetworkVersion: body.roadNetwork?.version ?? null,
  });
  return body;
}

export function requestIncidentRefresh(zoneId) {
  const sw = controller();
  if (!sw || typeof zoneId !== "string") return false;
  sw.postMessage({ type: "REFRESH_INCIDENT_AREA", zoneId });
  return true;
}

export function requestMapFreshness() {
  const sw = controller();
  if (!sw) return false;
  sw.postMessage({ type: "GET_MAP_FRESHNESS" });
  return true;
}

/**
 * `{ label, warning, zoneIds }` for a snapshot from the SW, e.g.
 * label "Tiles 2h old · Roads v42 · Zones 2". `warning` is set when tiles
 * inside an active incident zone are stale or have no recorded age: the map
 * must say it may be outdated rather than look confident.
 */
export function describeMapFreshness(snapshot) {
  if (!snapshot) return null;
  const { tiles = {}, roadNetwork = {}, zones = [] } = snapshot;
  const tileAge = tiles.incidentTiles ? tiles.incidentOldestAgeMs : tiles.oldestAgeMs;
  const parts = [
    `Tiles ${tileAge == null ? "age unknown" : `${formatAge(tileAge)} old`}`,
    `Roads ${roadNetwork.version ? `v${roadNetwork.version}` : "unversioned"}`,
  ];
  if (zones.length) parts.push(`Zones ${zones.length}`);
  let warning = null;
  if (tiles.incidentState === "stale") {
    warning = `Map may be outdated: incident-area tiles are ${formatAge(tiles.incidentOldestAgeMs)} old.`;
  } else if (tiles.incidentState === "missing") {
    warning = "No cached map tiles for the incident area yet. Refresh while online.";
  } else if (zones.length && tiles.unknownAge > 0) {
    warning = "Some cached map tiles have no recorded age. Refresh the incident area while online.";
  }
  return { label: parts.join(" · "), warning, zoneIds: zones.map((z) => z.id) };
}
