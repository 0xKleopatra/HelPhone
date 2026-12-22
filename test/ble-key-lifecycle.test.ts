import { describe, expect, it } from "vitest";
import {
  mergePartitionedStates,
  PersistentReplayCache,
  StationKeyRegistry,
} from "../src/lib/bleKeyLifecycle";

describe("BLE station key lifecycle & replay persistence (#1060)", () => {
  it("rejects revoked station keys", () => {
    const registry = new StationKeyRegistry();
    registry.issue("k1", "station-a", 1000);
    expect(registry.isTrusted("k1")).toBe(true);

    registry.revoke("k1");
    expect(registry.isTrusted("k1")).toBe(false);
  });

  it("rejects replayed sequence numbers across a simulated device reboot", () => {
    const beforeReboot = new PersistentReplayCache(100);
    expect(beforeReboot.accept("k1:inc-1", 5)).toBe(true);
    const persisted = beforeReboot.exportSnapshot();

    const afterReboot = new PersistentReplayCache(100, persisted);
    expect(afterReboot.accept("k1:inc-1", 5)).toBe(false);
    expect(afterReboot.accept("k1:inc-1", 4)).toBe(false);
    expect(afterReboot.accept("k1:inc-1", 6)).toBe(true);
  });

  it("converges deterministically on HQ rejoin after a 72h BLE partition", () => {
    const field = { "node-a": 12, "node-b": 4 };
    const hq = { "node-a": 9, "node-b": 15, "node-c": 3 };
    expect(mergePartitionedStates(field, hq)).toEqual(
      mergePartitionedStates(hq, field),
    );
  });
});
