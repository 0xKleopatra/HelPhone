/**
 * useFieldPowerManager — wires PowerManager into field-responder mode (#1105).
 *
 * Responsibilities:
 *  1. Initialise a PowerManager instance when the responder enters field mode
 *     and tear it down on exit.
 *  2. Feed geofence state from useGeofencing so the GPS sampling tier
 *     switches automatically as the responder crosses the incident boundary.
 *  3. Gate ZK proof execution behind the thermal threshold; return a
 *     `proofGate` helper the caller passes to generateLocationProof.
 *  4. Emit anonymised battery/thermal telemetry through the supplied
 *     `onTelemetry` callback (fleet dashboard, no exact location).
 *  5. Surface a `thermalDeferredNotice` flag so the UI can show the
 *     "Proving deferred — device too hot" banner required by AC-3.
 *
 * Usage:
 *   const power = useFieldPowerManager({
 *     active: responderIsInFieldMode,
 *     shelterId: currentShelterId,          // feeds the geofence check
 *     incidentLat, incidentLng,             // current assigned incident
 *     velocityMps: lastKnownVelocity,       // from GPS fix
 *     deviceTempCelsius: thermalApiReading, // null falls back to NOMINAL
 *     onTelemetry: (event) => api.post('/api/field/telemetry', event),
 *   });
 *
 *   // Inside the ZK proof flow:
 *   const gate = power.proofGate(epoch);
 *   if (gate.deferred) { showDeferredNotice(); return; }
 *   const proof = await generateLocationProof(…);
 *   power.recordCachedProof(epoch, proof);
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { PowerManager, ThermalState } from "../lib/powerManager.js";
import { useGeofencing } from "./useGeofencing.ts";

/**
 * Haversine distance in metres between two [lat, lng] pairs.
 * Kept local so the hook has no page-level import dependency.
 */
function distanceMetres(a, b) {
  if (!a || !b) return Infinity;
  const R = 6_371_000;
  const DEG = Math.PI / 180;
  const dLat = (b[0] - a[0]) * DEG;
  const dLng = (b[1] - a[1]) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * DEG) * Math.cos(b[0] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * @param {{
 *   active?: boolean,
 *   shelterId?: string | null,
 *   incidentLat?: number | null,
 *   incidentLng?: number | null,
 *   velocityMps?: number,
 *   deviceTempCelsius?: number | null,
 *   telemetryIntervalMs?: number,
 *   onTelemetry?: (event: object) => void,
 * }} options
 */
export function useFieldPowerManager({
  active = false,
  shelterId = null,
  incidentLat = null,
  incidentLng = null,
  velocityMps = 0,
  deviceTempCelsius = null,
  telemetryIntervalMs = 60_000,
  onTelemetry,
} = {}) {
  // Persistent manager instance across renders; only recreated on `active` toggle.
  const managerRef = useRef(/** @type {PowerManager|null} */ (null));

  // Geofence state comes from the existing useGeofencing hook so we reuse
  // the dwell-debounced containment logic from geofence.ts.
  const geo = useGeofencing(active ? shelterId : null);

  // Derived sampling tier (observable — updated each render when inputs change).
  const [samplingTier, setSamplingTier] = useState(null);

  // Whether the latest proofGate call was deferred due to heat (AC-3 banner).
  const [thermalDeferredNotice, setThermalDeferredNotice] = useState(false);

  // ── Lifecycle: create/destroy the manager with field mode ──────────────────
  useEffect(() => {
    if (!active) {
      managerRef.current?.releaseWakelock();
      managerRef.current = null;
      setSamplingTier(null);
      setThermalDeferredNotice(false);
      return;
    }
    managerRef.current = new PowerManager();
    return () => {
      managerRef.current?.releaseWakelock();
      managerRef.current = null;
    };
  }, [active]);

  // ── Sampling tier: recalculate whenever position or incident changes ───────
  useEffect(() => {
    if (!active || !managerRef.current) return;
    const lat = geo.lat;
    const lng = geo.lng;
    const dist =
      lat != null && lng != null && incidentLat != null && incidentLng != null
        ? distanceMetres([lat, lng], [incidentLat, incidentLng])
        : Infinity;
    const tier = managerRef.current.resolveSamplingTier(dist, velocityMps);
    setSamplingTier(tier);
  }, [active, geo.lat, geo.lng, incidentLat, incidentLng, velocityMps]);

  // ── Telemetry emission at the configured interval ─────────────────────────
  useEffect(() => {
    if (!active || !onTelemetry || !managerRef.current) return;
    const id = setInterval(async () => {
      const mgr = managerRef.current;
      if (!mgr) return;
      const thermalState =
        deviceTempCelsius != null
          ? mgr.getThermalStateForTemp(deviceTempCelsius)
          : ThermalState.NOMINAL;
      let batteryLevel = null;
      try {
        if (navigator.getBattery) {
          const batt = await navigator.getBattery();
          batteryLevel = batt.level;
        }
      } catch {
        // Battery Status API absent or blocked — omit level, do not throw.
      }
      onTelemetry(
        mgr.buildTelemetryEvent({
          samplingTier: samplingTier?.accuracy ?? "unknown",
          thermalState,
          batteryLevel,
          insideGeofence: geo.insidePolygon,
        }),
      );
    }, telemetryIntervalMs);
    return () => clearInterval(id);
  }, [active, onTelemetry, telemetryIntervalMs, samplingTier, deviceTempCelsius, geo.insidePolygon]);

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Evaluate whether a ZK proof for `epoch` can run now.
   * Deferred results also set the `thermalDeferredNotice` flag for the UI.
   *
   * @param {string} epoch
   * @returns {{ deferred: boolean, action: string, proof?: object, reason?: string }}
   */
  const proofGate = useCallback(
    (epoch) => {
      const mgr = managerRef.current;
      if (!mgr) return { deferred: false, action: "MANAGER_INACTIVE" };
      const thermalState =
        deviceTempCelsius != null
          ? mgr.getThermalStateForTemp(deviceTempCelsius)
          : ThermalState.NOMINAL;
      const result = mgr.evaluateProofExecution(epoch, thermalState);
      setThermalDeferredNotice(result.deferred === true);
      return result;
    },
    [deviceTempCelsius],
  );

  /**
   * Store a completed proof in the epoch cache so future calls to proofGate
   * for the same epoch are served without re-running WASM.
   *
   * @param {string} epoch
   * @param {object} proof
   */
  const recordCachedProof = useCallback((epoch, proof) => {
    managerRef.current?.recordCachedProof(epoch, proof);
  }, []);

  /**
   * Acquire a transient wakelock capped at maxHoldMs (≤ 5 s default).
   * Used by audio dispatch alerts so the phone wakes from pocket lock.
   *
   * @param {number} [maxHoldMs]
   */
  const acquireTransientWakelock = useCallback((maxHoldMs = 5000) => {
    return managerRef.current?.acquireTransientWakelock(maxHoldMs) ?? { acquired: false };
  }, []);

  /**
   * Evaluate the current presence state for a heartbeat timestamp.
   * Returns one of PresenceState.ACTIVE / DOZE_SUSPECTED / OFFLINE so the
   * server-side fleet view can suppress false absence during Android Doze.
   *
   * @param {number} lastHeartbeatTimeMs
   * @returns {string}
   */
  const evaluatePresence = useCallback((lastHeartbeatTimeMs) => {
    return managerRef.current?.evaluatePresenceState(lastHeartbeatTimeMs) ?? "UNKNOWN";
  }, []);

  return {
    /** Current GPS sampling tier object (null until active + GPS fix). */
    samplingTier,
    /** Geofence containment state from useGeofencing. */
    insideGeofence: geo.insidePolygon,
    /** Latitude from geofence watch. */
    lat: geo.lat,
    /** Longitude from geofence watch. */
    lng: geo.lng,
    /** Geolocation error string or null. */
    geoError: geo.error,
    /** True when the most recent proofGate call was deferred for thermal reasons. */
    thermalDeferredNotice,
    proofGate,
    recordCachedProof,
    acquireTransientWakelock,
    evaluatePresence,
  };
}
