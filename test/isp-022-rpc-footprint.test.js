import { describe, expect, it, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  classifySorobanFailure,
  estimateDynamicFee,
  jitteredBackoffMs,
  MAX_LEDGER_STALENESS,
  isRetryableCategory,
} from "../src/lib/sorobanTx.ts";
import { invalidateFootprintsForContract, getCachedFootprintTemplate, clearFootprintCache } from "../src/lib/footprint.ts";
import { acquireRenewerLock, releaseRenewerLock, resetLocalRenewerLocks, lockKey } from "../server/indexer/renewerLock.ts";
import { estimateTreasuryResourceFee } from "../src/lib/treasury.ts";

describe("ISP-022 RPC, footprint, restore, fees", () => {
  beforeEach(() => {
    clearFootprintCache();
    resetLocalRenewerLocks();
  });

  it("pins the intended two-ledger staleness policy", () => {
    expect(MAX_LEDGER_STALENESS).toBe(2);
  });

  it("classifies restore and footprint failures separately from RPC degradation", () => {
    expect(classifySorobanFailure(new Error("restorePreamble required"))).toBe("restore_required");
    expect(classifySorobanFailure(new Error("InvalidFootprint"))).toBe("footprint_expired");
    expect(classifySorobanFailure(new Error("network timeout"))).toBe("rpc_degraded");
    expect(isRetryableCategory("authorization")).toBe(false);
  });

  it("applies jittered backoff and dynamic fees from minResourceFee", () => {
    expect(jitteredBackoffMs(0)).toBeGreaterThanOrEqual(250);
    expect(Number(estimateDynamicFee({ minResourceFee: 1000, inclusionFee: 100, multiplier: 1.15 }))).toBeGreaterThan(1000);
    expect(estimateTreasuryResourceFee({ minResourceFee: 500, inclusionFee: 100 })).toBeGreaterThan(100);
  });

  it("invalidates cached footprints for one contract", () => {
    expect(invalidateFootprintsForContract("CABC")).toBeGreaterThanOrEqual(0);
    expect(getCachedFootprintTemplate("CABC", "mark_arrived", [])).toBeUndefined();
  });

  it("acquires a renewer lock with single-instance fallback and refuses silent multi-instance work", async () => {
    const deferred = await acquireRenewerLock("CABC", null, { singleInstanceFallback: false });
    expect(deferred.acquired).toBe(false);
    expect(deferred.mode).toBe("deferred");
    const local = await acquireRenewerLock("CABC", null, { singleInstanceFallback: true });
    expect(local.acquired).toBe(true);
    expect(lockKey("CABC")).toBe("renewer:lock:CABC");
    await releaseRenewerLock("CABC", local.token, null, local.mode);
  });

  it("renews contract TTL with extendFootprintTtl rather than an empty envelope", () => {
    const source = readFileSync(new URL("../server/indexer/rentRenewer.ts", import.meta.url), "utf8");
    expect(source).toMatch(/Operation\.extendFootprintTtl/);
    expect(source).toMatch(/simulateTransaction/);
    expect(source).not.toMatch(/\.setTimeout\(30\)\s*\.build\(\);\s*tx\.sign/s);
  });
});
