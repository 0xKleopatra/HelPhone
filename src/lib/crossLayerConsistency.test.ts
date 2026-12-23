import { describe, expect, it } from "vitest";
import {
  daoIntentValid,
  findContractDrift,
  reconcileHistory,
  splitBatch,
} from "./crossLayerConsistency";

describe("cross-layer consistency", () => {
  it("invalidates DAO intent after disconnect or network switch (#693)", () => {
    const intent = { network: "testnet", address: "GABC" };
    expect(daoIntentValid(intent, { address: "GABC", network: "testnet" })).toBe(true);
    expect(daoIntentValid(intent, null)).toBe(false);
    expect(daoIntentValid(intent, { address: "GABC", network: "mainnet" })).toBe(false);
  });

  it("detects field type drift across layers (#694)", () => {
    const drift = findContractDrift({
      exporter: [{ name: "reserve", type: "i128" }],
      bindings: [{ name: "reserve", type: "u64" }],
      wrappers: [{ name: "reserve", type: "string" }],
    });
    expect(drift).toEqual(["reserve"]);
  });

  it("marks optimistic-only entries unconfirmed (#695)", () => {
    const result = reconcileHistory(
      [{ id: "t1", status: "success" }],
      [{ id: "t1", status: "success" }, { id: "t2", status: "success" }],
    );
    expect(result[0].status).toBe("success");
    expect(result[1].status).toBe("unconfirmed");
  });

  it("caps batch size under surge (#696)", () => {
    expect(splitBatch([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
