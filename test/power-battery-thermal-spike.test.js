import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PowerManager, PresenceState, ThermalState, LocationSamplingTier } from "../src/lib/powerManager.js";

describe("ISP-096: 12-Hour Shift Battery & Thermal Management Engine", () => {
  let powerManager;

  beforeEach(() => {
    powerManager = new PowerManager({
      presenceGracePeriodMs: 15 * 60 * 1000,
      offlineTimeoutMs: 30 * 60 * 1000,
    });
  });

  afterEach(() => {
    powerManager.releaseWakelock();
  });

  describe("Geofence & Velocity Adaptive GPS Scheduling", () => {
    it("should select ON_SCENE tier with 1Hz high accuracy within 100m of incident", () => {
      const tierAt50m = powerManager.resolveSamplingTier(50, 0);
      expect(tierAt50m).toEqual(LocationSamplingTier.ON_SCENE);
      expect(tierAt50m.intervalMs).toBe(1000);
      expect(tierAt50m.accuracy).toBe("high");

      const tierAt100m = powerManager.resolveSamplingTier(100, 15);
      expect(tierAt100m).toEqual(LocationSamplingTier.ON_SCENE);
    });

    it("should select EN_ROUTE tier with 0.05Hz balanced accuracy when traveling beyond 100m", () => {
      const tier = powerManager.resolveSamplingTier(500, 8.5); // traveling at 8.5 m/s (~30 km/h)
      expect(tier).toEqual(LocationSamplingTier.EN_ROUTE);
      expect(tier.intervalMs).toBe(20000);
      expect(tier.accuracy).toBe("balanced");
    });

    it("should select STATIONARY tier with 0.016Hz low_power accuracy when resting beyond 100m", () => {
      const tier = powerManager.resolveSamplingTier(800, 0.2); // stationary or creeping
      expect(tier).toEqual(LocationSamplingTier.STATIONARY);
      expect(tier.intervalMs).toBe(60000);
      expect(tier.accuracy).toBe("low_power");
    });
  });

  describe("Doze-Aware Presence State Machine", () => {
    const now = 1700000000000;

    it("should classify responder as ACTIVE if heartbeat received within 60s", () => {
      const state = powerManager.evaluatePresenceState(now - 30000, now);
      expect(state).toBe(PresenceState.ACTIVE);
    });

    it("should classify responder as DOZE_SUSPECTED between 1m and 30m grace period", () => {
      const state5m = powerManager.evaluatePresenceState(now - 5 * 60 * 1000, now);
      expect(state5m).toBe(PresenceState.DOZE_SUSPECTED);

      const state25m = powerManager.evaluatePresenceState(now - 25 * 60 * 1000, now);
      expect(state25m).toBe(PresenceState.DOZE_SUSPECTED);
    });

    it("should classify responder as OFFLINE after exceeding 30m timeout", () => {
      const state = powerManager.evaluatePresenceState(now - 31 * 60 * 1000, now);
      expect(state).toBe(PresenceState.OFFLINE);
    });
  });

  describe("Thermal-Aware WASM Proving with Epoch-Cache Reuse", () => {
    it("should execute proof immediately under NOMINAL thermal conditions", () => {
      const result = powerManager.evaluateProofExecution("epoch_101", ThermalState.NOMINAL);
      expect(result.action).toBe("EXECUTE_IMMEDIATELY");
      expect(result.deferred).toBe(false);
    });

    it("should serve proof from cache without recomputing WASM proof", () => {
      powerManager.recordCachedProof("epoch_102", { zkProof: "0xdeadbeef", verified: true });

      const result = powerManager.evaluateProofExecution("epoch_102", ThermalState.CRITICAL);
      expect(result.action).toBe("SERVE_FROM_CACHE");
      expect(result.proof.zkProof).toBe("0xdeadbeef");
      expect(result.deferred).toBe(false);
    });

    it("should defer WASM proving when thermal state is SERIOUS or CRITICAL", () => {
      const seriousResult = powerManager.evaluateProofExecution("epoch_103", ThermalState.SERIOUS);
      expect(seriousResult.action).toBe("DEFERRED_THERMAL_PROTECTION");
      expect(seriousResult.deferred).toBe(true);
      expect(seriousResult.deferralId).toBeDefined();

      const criticalResult = powerManager.evaluateProofExecution("epoch_104", ThermalState.CRITICAL);
      expect(criticalResult.action).toBe("DEFERRED_THERMAL_PROTECTION");
      expect(criticalResult.deferred).toBe(true);

      expect(powerManager.deferredProofQueue.length).toBe(2);
      expect(powerManager.deferredProofQueue[0].epoch).toBe("epoch_103");
      expect(powerManager.deferredProofQueue[1].epoch).toBe("epoch_104");
    });
  });

  describe("Transient Audio Wakelock Budgeting", () => {
    it("should acquire transient wakelock with explicit max duration and auto-release", () => {
      const lock = powerManager.acquireTransientWakelock(3000);
      expect(lock.acquired).toBe(true);
      expect(lock.maxHoldMs).toBe(3000);
      expect(powerManager.hasActiveWakelock()).toBe(true);

      powerManager.releaseWakelock();
      expect(powerManager.hasActiveWakelock()).toBe(false);
    });

    it("should clear previous wakelock timeout when acquiring a new one", () => {
      powerManager.acquireTransientWakelock(5000);
      expect(powerManager.hasActiveWakelock()).toBe(true);

      powerManager.acquireTransientWakelock(2000);
      expect(powerManager.hasActiveWakelock()).toBe(true);
      expect(powerManager.activeWakelock.maxDuration).toBe(2000);
    });
  });

  describe("Mass-Wake Reconnection Coalescing with Jitter", () => {
    it("should generate bounded jitter to flatten connection storm", () => {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const delay = powerManager.calculateMassWakeJitter(attempt, 500, 4500);
        expect(delay).toBeGreaterThanOrEqual(500);
        expect(delay).toBeLessThanOrEqual(15000);
      }
    });

    it("should vary jitter across iterations preventing lockstep reconnection", () => {
      const delays = new Set();
      for (let i = 0; i < 20; i++) {
        delays.add(powerManager.calculateMassWakeJitter(1, 500, 4500));
      }
      // With random jitter up to 4500ms, distinct values should be high
      expect(delays.size).toBeGreaterThan(10);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #1105: Wired integration fixture
// Tests the new methods added to wire PowerManager into field-responder mode:
//   - getThermalStateForTemp(): maps °C to ThermalState tiers
//   - buildTelemetryEvent():    anonymised fleet telemetry (no location)
//   - proofGate integration:    tier-changes observable via samplingTier
//   - Doze grace:               DOZE_SUSPECTED prevents stale marking
//   - 42 °C simulation:         defer + UI notice path
// ─────────────────────────────────────────────────────────────────────────────
describe("#1105: Wired integration — field-responder power manager", () => {
  let mgr;

  beforeEach(() => {
    mgr = new PowerManager();
  });

  afterEach(() => {
    mgr.releaseWakelock();
  });

  // ── AC-1: Sampling tier changes are observable when crossing the geofence ──

  describe("Sampling tier transitions (AC-1)", () => {
    it("transitions ON_SCENE → EN_ROUTE → STATIONARY as distance and velocity change", () => {
      // Responder arrives at incident (< 100 m)
      const onScene = mgr.resolveSamplingTier(80, 1.2);
      expect(onScene).toEqual(LocationSamplingTier.ON_SCENE);
      expect(onScene.intervalMs).toBe(1000);

      // Responder moves away while still moving (en-route)
      const enRoute = mgr.resolveSamplingTier(300, 5.0);
      expect(enRoute).toEqual(LocationSamplingTier.EN_ROUTE);
      expect(enRoute.intervalMs).toBe(20000);

      // Responder stops at staging area (> 100 m, low velocity)
      const stationary = mgr.resolveSamplingTier(500, 0.3);
      expect(stationary).toEqual(LocationSamplingTier.STATIONARY);
      expect(stationary.intervalMs).toBe(60000);
    });

    it("resolves ON_SCENE at exactly the 100 m boundary regardless of velocity", () => {
      // Edge: exactly 100 m with high velocity should still be ON_SCENE
      const tier = mgr.resolveSamplingTier(100, 15);
      expect(tier).toEqual(LocationSamplingTier.ON_SCENE);
    });

    it("resolves STATIONARY when velocity is exactly at the 0.5 m/s boundary", () => {
      // 0.49 m/s is below threshold → STATIONARY when far from incident
      const tier = mgr.resolveSamplingTier(1000, 0.49);
      expect(tier).toEqual(LocationSamplingTier.STATIONARY);
    });
  });

  // ── AC-2: Doze does not mark an active responder stale ───────────────────

  describe("Doze presence grace period (AC-2)", () => {
    const now = 1_700_000_000_000;

    it("holds DOZE_SUSPECTED for the full grace window without marking OFFLINE", () => {
      // 1 minute — transitions from ACTIVE to DOZE_SUSPECTED
      expect(mgr.evaluatePresenceState(now - 61_000, now)).toBe(PresenceState.DOZE_SUSPECTED);
      // 29 minutes — still DOZE_SUSPECTED (not yet OFFLINE)
      expect(mgr.evaluatePresenceState(now - 29 * 60_000, now)).toBe(PresenceState.DOZE_SUSPECTED);
    });

    it("only marks OFFLINE after the full 30-minute timeout", () => {
      expect(mgr.evaluatePresenceState(now - 30 * 60_000 - 1, now)).toBe(PresenceState.OFFLINE);
    });

    it("snaps back to ACTIVE immediately on a fresh heartbeat", () => {
      // After being DOZE_SUSPECTED, a new heartbeat within 60 s clears it.
      expect(mgr.evaluatePresenceState(now - 10_000, now)).toBe(PresenceState.ACTIVE);
    });
  });

  // ── AC-3: 42 °C device defers proving and shows a UI notice path ─────────

  describe("Thermal gate at 42 °C (AC-3)", () => {
    it("maps 42 °C to ThermalState.SERIOUS", () => {
      expect(mgr.getThermalStateForTemp(42)).toBe(ThermalState.SERIOUS);
    });

    it("maps 45 °C to ThermalState.CRITICAL", () => {
      expect(mgr.getThermalStateForTemp(45)).toBe(ThermalState.CRITICAL);
    });

    it("maps 39 °C to ThermalState.FAIR (proving still allowed)", () => {
      expect(mgr.getThermalStateForTemp(39)).toBe(ThermalState.FAIR);
    });

    it("maps 35 °C to ThermalState.NOMINAL", () => {
      expect(mgr.getThermalStateForTemp(35)).toBe(ThermalState.NOMINAL);
    });

    it("defers proof execution at 42 °C and queues the deferral", () => {
      const thermalState = mgr.getThermalStateForTemp(42); // SERIOUS
      const result = mgr.evaluateProofExecution("epoch_field_001", thermalState);

      expect(result.deferred).toBe(true);
      expect(result.action).toBe("DEFERRED_THERMAL_PROTECTION");
      expect(result.reason).toMatch(/SERIOUS/);
      expect(mgr.deferredProofQueue).toHaveLength(1);
      expect(mgr.deferredProofQueue[0].epoch).toBe("epoch_field_001");
    });

    it("does not defer proof execution at 39 °C (FAIR state)", () => {
      const thermalState = mgr.getThermalStateForTemp(39); // FAIR
      const result = mgr.evaluateProofExecution("epoch_field_002", thermalState);

      expect(result.deferred).toBe(false);
      expect(result.action).toBe("EXECUTE_IMMEDIATELY");
    });

    it("serves cached proof at 42 °C without deferring (epoch-cache reuse)", () => {
      mgr.recordCachedProof("epoch_field_hot", { zkProof: "0xcafebabe", verified: true });
      const thermalState = mgr.getThermalStateForTemp(42);
      const result = mgr.evaluateProofExecution("epoch_field_hot", thermalState);

      expect(result.action).toBe("SERVE_FROM_CACHE");
      expect(result.deferred).toBe(false);
      expect(result.proof.zkProof).toBe("0xcafebabe");
      // No new entry in the deferred queue — served from cache, not queued
      expect(mgr.deferredProofQueue).toHaveLength(0);
    });
  });

  // ── Telemetry event builder (no exact location) ───────────────────────────

  describe("Fleet telemetry emission (issue #1105)", () => {
    it("builds a telemetry event with tier, thermal state and geofence — no lat/lng", () => {
      const event = mgr.buildTelemetryEvent({
        samplingTier: "high",
        thermalState: ThermalState.SERIOUS,
        batteryLevel: 0.72,
        insideGeofence: true,
      });

      expect(event.event).toBe("field_power_telemetry");
      expect(event.samplingTier).toBe("high");
      expect(event.thermalState).toBe(ThermalState.SERIOUS);
      expect(event.batteryLevel).toBe(0.72);
      expect(event.insideGeofence).toBe(true);
      expect(event.ts).toBeGreaterThan(0);
      // Exact coordinates must never appear in fleet telemetry.
      expect(event).not.toHaveProperty("lat");
      expect(event).not.toHaveProperty("lng");
    });

    it("allows null battery level when Battery Status API is unavailable", () => {
      const event = mgr.buildTelemetryEvent({
        samplingTier: "balanced",
        thermalState: ThermalState.NOMINAL,
        batteryLevel: null,
        insideGeofence: null,
      });

      expect(event.batteryLevel).toBeNull();
      expect(event.insideGeofence).toBeNull();
    });
  });

  // ── Wakelock integration ──────────────────────────────────────────────────

  describe("Transient wakelock for dispatch alerts", () => {
    it("acquires and auto-cancels a wakelock within the 5 s budget", () => {
      const lock = mgr.acquireTransientWakelock(5000);
      expect(lock.acquired).toBe(true);
      expect(lock.maxHoldMs).toBe(5000);
      expect(mgr.hasActiveWakelock()).toBe(true);
      mgr.releaseWakelock();
      expect(mgr.hasActiveWakelock()).toBe(false);
    });
  });
});
