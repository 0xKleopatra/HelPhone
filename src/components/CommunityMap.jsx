import { useEffect, useRef, useState } from "react";
import { createOverlayRenderer } from "../lib/offscreenCanvas.ts";
import { decideRenderTier } from "../lib/renderTier.ts";
import { CrossRouteResourceManager, MapboxGLResourceManager } from "../lib/memoryLeakFixes.ts";
import { DEFAULT_LONG_TASK_THRESHOLDS, LongTaskMonitor } from "../lib/mainThreadOptimization.ts";
import ClusteredMapLayer from "./ClusteredMapLayer.jsx";
import { useReducedMotion } from "../hooks/useReducedMotion.js";
import {
  describeMapFreshness,
  requestIncidentRefresh,
  requestMapFreshness,
  syncDisasterUpdates,
} from "../lib/mapFreshnessClient.js";

const MAP_WIDTH = 1140;
const MAP_HEIGHT = 540;

/**
 * `overlays` (optional): markers animated on a canvas layered over the SVG.
 * The canvas is rendered by a Web Worker via OffscreenCanvas where supported,
 * so the animation is unaffected by main-thread work. `onRenderStats` receives
 * the measured frame rate once per second.
 */
export default function CommunityMap({
  // ADR-008: when live incident points are supplied, render clustered markers
  // instead of raw pins. The SVG below stays the decorative base map.
  points = null,
  viewState = { longitude: 0, latitude: 20, zoom: 2 },
  width = MAP_WIDTH,
  height = MAP_HEIGHT,
  onMarkerClick,
  overlays,
  onRenderStats,
  viewportTransform,
  mapInstance,
  resourceManager,
  longTaskThresholds = DEFAULT_LONG_TASK_THRESHOLDS,
  onLongTask,
  onLongTaskTelemetry,
  ...clusterOptions
}) {
  const canvasRef = useRef(null);
  const rendererRef = useRef(null);
  const rendererCanvasRef = useRef(null);
  const rendererGenerationRef = useRef(0);
  const statsRef = useRef(onRenderStats);
  statsRef.current = onRenderStats;
  const longTaskCallbackRef = useRef(onLongTask);
  longTaskCallbackRef.current = onLongTask;
  const longTaskTelemetryRef = useRef(onLongTaskTelemetry);
  longTaskTelemetryRef.current = onLongTaskTelemetry;
  const resourceManagerRef = useRef(null);
  if (!resourceManagerRef.current) {
    resourceManagerRef.current = resourceManager ?? new CrossRouteResourceManager();
  }
  const getMapboxManager = () => {
    const mgr = resourceManager ?? resourceManagerRef.current;
    return typeof mgr?.getMapboxManager === "function"
      ? mgr.getMapboxManager()
      : mgr instanceof MapboxGLResourceManager
        ? mgr
        : resourceManagerRef.current.getMapboxManager();
  };
  // A canvas whose control was transferred can't be reused; bump the key to
  // remount a fresh one in main-thread mode if the worker dies.
  const [mountKey, setMountKey] = useState(0);
  const [forceMain, setForceMain] = useState(false);
  const [renderTier, setRenderTier] = useState("canvas2d");
  const [degradedMap, setDegradedMap] = useState(false);
  const [tierReady, setTierReady] = useState(false);
  const viewportOwnerRef = useRef(viewState);
  const [mapStatus, setMapStatus] = useState("operational"); // 'operational' | 'updating' | 'anomaly'
  const [statusMessage, setStatusMessage] = useState(null);
  // ISP-019 (#688): per-layer age of the offline map, from the service worker.
  const [freshness, setFreshness] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const hasOverlay = overlays !== undefined;
  // Gate all SVG/SMIL/canvas animations when reduced motion is preferred (#1102).
  const reduced = useReducedMotion();

  useEffect(() => {
    if (!mapInstance || typeof mapInstance.getCanvas !== "function") return undefined;
    const canvas = mapInstance.getCanvas();
    const onLost = (event) => {
      event?.preventDefault?.();
      setDegradedMap(true);
      setMapStatus("updating");
      setStatusMessage("Map graphics context lost. Restoring the base map before overlay pins.");
    };
    const onRestored = () => {
      try {
        mapInstance.resize?.();
        mapInstance.triggerRepaint?.();
      } catch {
        // Base map restore is best-effort; viewport stays owned by CommunityMap.
      }
      setMapStatus("operational");
      setStatusMessage(null);
    };
    canvas?.addEventListener?.("webglcontextlost", onLost);
    canvas?.addEventListener?.("webglcontextrestored", onRestored);
    return () => {
      canvas?.removeEventListener?.("webglcontextlost", onLost);
      canvas?.removeEventListener?.("webglcontextrestored", onRestored);
    };
  }, [mapInstance]);

  useEffect(() => {
    const mapboxMgr = getMapboxManager();
    if (mapInstance) {
      mapboxMgr.setMap(mapInstance);
    }
    return () => {
      if (mapInstance) {
        mapboxMgr.dispose();
      }
    };
  }, [mapInstance]);

  useEffect(() => {
    const monitor = new LongTaskMonitor(longTaskThresholds, {
      route: "/help",
      onTelemetry: (evt) => longTaskTelemetryRef.current?.(evt),
    });
    monitor.startMonitoring((metrics) => {
      longTaskCallbackRef.current?.(metrics);
    });
    return () => {
      monitor.stopMonitoring();
    };
  }, [longTaskThresholds?.warningMs, longTaskThresholds?.criticalMs]);

  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    const mapboxMgr = getMapboxManager();
    const handleSwMessage = (event) => {
      const data = event.data || {};
      if (data.type === "TILE_REVOKED") {
        setMapStatus("updating");
        setStatusMessage("Upstream map tiles revoked. Refreshing secure cache...");
      } else if (data.type === "TILES_PURGED") {
        setMapStatus("updating");
        setStatusMessage("Tile cache purged. Fetching fresh verified tiles...");
        setTimeout(() => {
          setMapStatus("operational");
          setStatusMessage(null);
        }, 3000);
      } else if (data.type === "TILE_ANOMALY") {
        setMapStatus("anomaly");
        setStatusMessage(`Tile integrity anomaly detected (${data.payload?.reason || "rejected"}).`);
      } else if (data.type === "MAP_FRESHNESS") {
        setFreshness(describeMapFreshness(data.snapshot));
      } else if (data.type === "INCIDENT_AREA_REFRESHED" || data.type === "INCIDENT_AREA_REFRESH_FAILED") {
        setRefreshing(false);
      }
    };
    navigator.serviceWorker.addEventListener("message", handleSwMessage);
    mapboxMgr.registerEventListener("message", handleSwMessage, navigator.serviceWorker);
    requestMapFreshness();
    void syncDisasterUpdates().catch(() => undefined);
    return () => navigator.serviceWorker.removeEventListener("message", handleSwMessage);
  }, []);

  const handleRefreshIncidentArea = () => {
    const ids = freshness?.zoneIds ?? [];
    if (!ids.length) return;
    setRefreshing(true);
    ids.forEach((id) => requestIncidentRefresh(id));
  };

  const handlePurgeTiles = () => {
    if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
      setMapStatus("updating");
      setStatusMessage("Purging map tile cache...");
      navigator.serviceWorker.controller.postMessage({ type: "PURGE_TILES" });
    }
  };

  useEffect(() => {
    viewportOwnerRef.current = viewState;
  }, [viewState]);

  useEffect(() => {
    let cancelled = false;
    const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    decideRenderTier({
      canvas: canvasRef.current,
      mapboxOwnsWebGl: Boolean(mapInstance),
      forceWebGpuFailure: params?.get("forceWebGpuFailure") === "1",
      forceTransferFailure: params?.get("forceTransferFailure") === "1",
      forceWorkerFailure: params?.get("forceWorkerFailure") === "1",
    }).then((decision) => {
      if (cancelled) return;
      setRenderTier(decision.tier);
      setDegradedMap(decision.degraded || decision.tier === "canvas2d");
      if (decision.tier === "canvas2d") setForceMain(true);
      setTierReady(true);
    }).catch(() => {
      if (!cancelled) {
        setRenderTier("canvas2d");
        setDegradedMap(true);
        setForceMain(true);
        setTierReady(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [mapInstance]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!tierReady || !hasOverlay || !canvas) return undefined;
    const mapboxMgr = getMapboxManager();
    let renderer = rendererRef.current;
    if (rendererCanvasRef.current !== canvas) {
      if (renderer) {
        mapboxMgr.unregisterOverlay(renderer);
        renderer.destroy();
      }
      rendererRef.current = null;
      rendererCanvasRef.current = null;
      try {
        renderer = createOverlayRenderer(canvas, {
          width: MAP_WIDTH,
          height: MAP_HEIGHT,
          dpr: Math.min(window.devicePixelRatio || 1, 2),
          forceMainThread: forceMain,
          onStats: (s) => statsRef.current?.(s),
          onError: () => {
            setForceMain(true);
            setDegradedMap(true);
            setRenderTier("canvas2d");
            setMountKey((k) => k + 1);
          },
        });
      } catch (error) {
        if (forceMain) throw error;
        console.error("[CommunityMap] Offscreen worker setup failed; retrying on the main thread.", error);
        setForceMain(true);
        setMountKey((k) => k + 1);
        return undefined;
      }
      rendererRef.current = renderer;
      rendererCanvasRef.current = canvas;
      mapboxMgr.registerOverlay(renderer);
    }
    const generation = ++rendererGenerationRef.current;
    return () => {
      queueMicrotask(() => {
        if (rendererGenerationRef.current !== generation) return;
        if (rendererRef.current === renderer) {
          mapboxMgr.dispose();
          rendererRef.current = null;
          rendererCanvasRef.current = null;
        }
      });
    };
  }, [hasOverlay, mountKey, forceMain, tierReady]);

  useEffect(() => {
    rendererRef.current?.setOverlays(overlays ?? []);
  }, [overlays, mountKey, forceMain]);

  useEffect(() => {
    if (viewportTransform) {
      rendererRef.current?.setViewport?.(viewportTransform);
    }
  }, [viewportTransform, mountKey, forceMain]);

  return (
    <div style={{ position: "relative", width: "100%" }}>
    <svg
      viewBox="0 0 1140 540"
      style={{
        display: "block",
        width: "100%",
        height: "auto",
      }}
    >
      <defs>
        <pattern
          id="mdgrid"
          width="48"
          height="48"
          patternUnits="userSpaceOnUse"
        >
          <path
            d="M48 0H0V48"
            fill="none"
            stroke="#B9AE9C"
            strokeWidth="1"
            opacity="0.5"
          />
        </pattern>
      </defs>
      <rect width="1140" height="540" fill="#E7DAC2" />
      <rect width="1140" height="540" fill="url(#mdgrid)" />

      {/* Organic blobs */}
      <path
        d="M120 120 Q260 70 430 130 T720 150 Q620 280 700 360 Q500 430 360 380 Q200 410 150 300 Z"
        fill="#3F8487"
        opacity="0.07"
      />
      <path
        d="M760 90 Q940 110 1010 230 Q1060 360 920 430 Q820 470 770 360 Q820 240 740 190 Z"
        fill="#7357FF"
        opacity="0.06"
      />

      {/* Roads */}
      <path
        d="M0 200 Q300 160 560 240 T1140 210"
        fill="none"
        stroke="#B9AE9C"
        strokeWidth="3"
        opacity="0.7"
      />
      <path
        d="M180 0 Q230 220 360 320 T520 540"
        fill="none"
        stroke="#B9AE9C"
        strokeWidth="3"
        opacity="0.7"
      />
      <path
        d="M1140 380 Q860 350 700 400 T300 470"
        fill="none"
        stroke="#B9AE9C"
        strokeWidth="2.5"
        opacity="0.6"
      />
      <path
        d="M860 0 Q900 180 1000 280"
        fill="none"
        stroke="#B9AE9C"
        strokeWidth="2.5"
        opacity="0.6"
      />

      {/* Active routes */}
      <path
        d="M560 300 Q470 230 360 210"
        fill="none"
        stroke="#3F8487"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray="9 11"
        style={reduced ? undefined : { animation: "mddash 1.4s linear infinite" }}
      />
      <path
        d="M560 300 Q700 280 820 200"
        fill="none"
        stroke="#7357FF"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray="9 11"
        style={reduced ? undefined : { animation: "mddash 1.7s linear infinite" }}
      />
      <path
        d="M560 300 Q620 400 760 420"
        fill="none"
        stroke="#FF7A6B"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray="9 11"
        style={reduced ? undefined : { animation: "mddash 1.2s linear infinite" }}
      />

      {/* Responder pins */}
      <g>
        <circle cx="360" cy="210" r="9" fill="#3F8487" opacity="0.35">
          {!reduced && <animate attributeName="r" values="9;26;9" dur="3.2s" repeatCount="indefinite" />}
          {!reduced && <animate attributeName="opacity" values="0.4;0;0.4" dur="3.2s" repeatCount="indefinite" />}
        </circle>
        <circle
          cx="360"
          cy="210"
          r="7"
          fill="#3F8487"
          stroke="#ECE0CC"
          strokeWidth="2.5"
        />
      </g>
      <g>
        <circle cx="820" cy="200" r="9" fill="#7357FF" opacity="0.35">
          {!reduced && <animate attributeName="r" values="9;24;9" dur="3.6s" repeatCount="indefinite" />}
          {!reduced && <animate attributeName="opacity" values="0.4;0;0.4" dur="3.6s" repeatCount="indefinite" />}
        </circle>
        <circle
          cx="820"
          cy="200"
          r="7"
          fill="#7357FF"
          stroke="#ECE0CC"
          strokeWidth="2.5"
        />
      </g>
      <g>
        <circle cx="760" cy="420" r="9" fill="#FF7A6B" opacity="0.35">
          {!reduced && <animate attributeName="r" values="9;24;9" dur="2.8s" repeatCount="indefinite" />}
          {!reduced && <animate attributeName="opacity" values="0.4;0;0.4" dur="2.8s" repeatCount="indefinite" />}
        </circle>
        <circle
          cx="760"
          cy="420"
          r="7"
          fill="#FF7A6B"
          stroke="#ECE0CC"
          strokeWidth="2.5"
        />
      </g>

      {/* Central request pin */}
      <g>
        <circle cx="560" cy="300" r="14" fill="#FF7A6B" opacity="0.3">
          {!reduced && <animate attributeName="r" values="14;40;14" dur="2.4s" repeatCount="indefinite" />}
          {!reduced && <animate attributeName="opacity" values="0.5;0;0.5" dur="2.4s" repeatCount="indefinite" />}
        </circle>
        <circle
          cx="560"
          cy="300"
          r="13"
          fill="#234B4E"
          stroke="#ECE0CC"
          strokeWidth="3"
        />
        <circle cx="560" cy="300" r="4.5" fill="#FF7A6B" />
      </g>
      <text
        x="560"
        y="268"
        textAnchor="middle"
        fontFamily="VT323, monospace"
        fontSize="18"
        fill="#234B4E"
      >
        REQUEST 04:12
      </text>
    </svg>
    {points && (
      <ClusteredMapLayer
        points={points}
        viewState={viewState}
        width={width}
        height={height}
        onMarkerClick={onMarkerClick}
        style={{ position: "absolute", inset: 0, zIndex: 6, pointerEvents: onMarkerClick ? "auto" : "none" }}
        {...clusterOptions}
      />
    )}
    {hasOverlay && (
      <canvas
        key={mountKey}
        ref={canvasRef}
        aria-hidden="true"
        data-testid="map-overlay-canvas"
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      />
    )}
    {degradedMap && (
      <div
        role="status"
        data-testid="map-degraded-mode"
        data-render-tier={renderTier}
        style={{
          position: "absolute",
          bottom: 10,
          left: 10,
          background: "rgba(35, 75, 78, 0.88)",
          color: "#ECE0CC",
          padding: "4px 8px",
          borderRadius: 4,
          fontSize: 11,
          zIndex: 9,
        }}
      >
        Simplified map mode ({renderTier})
      </div>
    )}
    {statusMessage && (
      <div
        role="status"
        aria-live="polite"
        style={{
          position: "absolute",
          top: 10,
          left: 10,
          right: 10,
          background: mapStatus === "anomaly" ? "rgba(220, 53, 69, 0.9)" : "rgba(35, 75, 78, 0.9)",
          color: "#ECE0CC",
          padding: "6px 12px",
          borderRadius: 4,
          fontSize: 12,
          fontFamily: "monospace",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          zIndex: 10,
        }}
      >
        <span>{statusMessage}</span>
        <button
          type="button"
          onClick={handlePurgeTiles}
          style={{
            background: "#FF7A6B",
            border: "none",
            color: "#234B4E",
            padding: "2px 8px",
            borderRadius: 3,
            cursor: "pointer",
            fontWeight: "bold",
            fontSize: 11,
          }}
        >
          Purge & Refresh
        </button>
      </div>
    )}
    </div>
  );
}
