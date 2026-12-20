import { describe, expect, it } from "vitest";
import {
  BLE_BEACON_VERSION,
  FRAGMENT_MAGIC,
  MAX_MESSAGE_BYTES,
} from "../src/lib/bleRelay";
import evidence from "../docs/spikes/results/ble-go-nogo-evidence.json";

describe("BLE go/no-go evidence & beacon vector (#1061)", () => {
  it("records measurements for two Android device classes and red-team mitigations", () => {
    expect(evidence.androidClasses).toHaveLength(2);
    expect(evidence.redTeam.length).toBeGreaterThanOrEqual(3);
  });

  it("matches wire format v0 constants for dongle-crafted beacon vectors", () => {
    const header = new Uint8Array([FRAGMENT_MAGIC, BLE_BEACON_VERSION, 0, 1]);
    expect(header[0]).toBe(0x48);
    expect(header[1]).toBe(0);
    expect(MAX_MESSAGE_BYTES).toBe(2048);
  });
});
