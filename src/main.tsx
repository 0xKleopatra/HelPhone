import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { WalletProvider } from "./contexts/WalletContext";
import { i18nReady } from "./i18n";
import ErrorBoundary from "./components/ErrorBoundary";
import OfflineIndicator from "./components/OfflineIndicator";
import { initThemeEngine } from "./styles/themeEngine";
import { bootstrapMultiTabSync } from "./lib/swChannel";
import { initHelpStoreChannelSync } from "./stores/helpStore";
import { scheduleKeyDerivationBenchmark } from "./lib/pbkdf2Key";
import {
  initResourceHints,
  registerRouteLoaders,
  attachIntentPrefetch,
} from "./lib/resourceHints";
import { startHeapForensics } from "./lib/heapForensics";
import { startFlagSync } from "./lib/featureFlags";
import { bootReputationPinCheck } from "./lib/rankingIntegrity";
import { trackOfflineGap } from "./lib/telemetry";
import App from "./App";
import "./App.css";
import "./styles/theme.css";

// Heavy routes (Mapbox GL, ZK/WASM prover, Stellar RPC) are code-split so they
// are only fetched when the user actually navigates to them, keeping the
// initial bundle and Time-To-Interactive low.
const loadHelp = () => import("./pages/Help");
const loadRanking = () => import("./pages/Ranking");
const loadAdmin = () => import("./pages/Admin");
const loadKiosk = () => import("./pages/Kiosk");
const Help = lazy(loadHelp);
const Ranking = lazy(loadRanking);
const Admin = lazy(loadAdmin);
const Kiosk = lazy(loadKiosk);
// #608 spike: WebGPU spatial-clustering prototype + benchmark harness (ADR-008).
const ClusterLab = lazy(() => import("./components/WebGPUMap"));
// Telemetry lab: backpressure drop ledger & binary decode benchmark (ADR-014 / ISP-032).
const TelemetryLab = lazy(() => import("./components/TelemetryLab"));
// ADR-022 calibration dashboard (this PR).
const CalibrationDashboard = lazy(() => import("./pages/CalibrationDashboard"));

function RouteFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        minHeight: "100vh",
        color: "#234B4E",
        fontFamily: "system-ui, sans-serif",
        fontSize: "0.95rem",
      }}
    >
      Loading…
    </div>
  );
}

initThemeEngine();
bootReputationPinCheck();
// Measure PBKDF2 latency off the critical path so a slow device is surfaced early.
scheduleKeyDerivationBenchmark();

// #542: runtime resource hints + hover/focus/touch intent prefetching of the
// code-split route chunks (same loaders as the lazy() routes above, so the
// chunk is fetched exactly once).
initResourceHints();
registerRouteLoaders({
  "/help": loadHelp,
  "/ranking": loadRanking,
  "/admin": loadAdmin,
  "/kiosk": loadKiosk,
});
attachIntentPrefetch();

// Field diagnostics: kill-switch propagation (#797), offline-gap accounting
// for RUM (#796) and low-overhead heap forensics (#793).
startFlagSync();
trackOfflineGap();
startHeapForensics();

function render() {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <ErrorBoundary>
        {/*
          WalletProvider wraps the entire app so that any page can access
          wallet state via useWallet() without prop-drilling.
          StellarWalletsKit.init() is called inside WalletProvider's useEffect,
          replacing the previous global side-effect at module load time.
        */}
        <WalletProvider>
          <BrowserRouter>
            <OfflineIndicator />
            <Suspense fallback={<RouteFallback />}>
              <Routes>
                <Route path="/" element={<App />} />
                <Route path="/help" element={<Help />} />
                <Route path="/ranking" element={<Ranking />} />
                <Route path="/admin" element={<Admin />} />
                <Route path="/kiosk" element={<Kiosk />} />
                <Route path="/lab/cluster-bench" element={<ClusterLab />} />
                <Route path="/lab/telemetry" element={<TelemetryLab />} />
                <Route path="/lab/telemetry-bench" element={<TelemetryLab />} />
                <Route path="/lab/eta-calibration" element={<CalibrationDashboard />} />
              </Routes>
            </Suspense>
          </BrowserRouter>
        </WalletProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

// Issue #516: multi-tab coordination. One tab (the Web-Locks leader) runs the
// Soroban/SSE poller and fans contract lifecycle events out to every other tab
// via BroadcastChannel + the service worker; CRDT stores listen for remote ops.
initHelpStoreChannelSync();
void bootstrapMultiTabSync();

// Wait for translation bundles to load before first render so the page
// never flashes untranslated keys.
i18nReady.then(render).catch(() => {
  // Translation load failed (e.g. offline) — render anyway with fallback keys.
  render();
});

// #605 / ISP-002: warm and verify the sharded aegis artifacts in the
// background so the first prove only pays WASM compile, not network download.
// Failure is non-fatal (e.g. assets absent in a bare test build).
if (typeof window !== "undefined") {
  window.setTimeout(() => {
    import("./lib/zkDispatch.js")
      .then(({ precompileZkAssets }) => precompileZkAssets({ baseUrl: "/zk-assets" }))
      .catch(() => {});
  }, 1500);
}
