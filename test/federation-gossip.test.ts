import { describe, expect, it } from "vitest";
import {
  diffVectorClocks,
  GOSSIP_FANOUT_K,
  isValidGossipEnvelope,
  mergeVectorClocks,
  selectGossipTargets,
} from "../src/services/federationGossip";

describe("federation gossip fan-out and anti-entropy (#875)", () => {
  it("caps gossip fan-out at k=3 and excludes origin", () => {
    const targets = selectGossipTargets(["n1", "n2", "n3", "n4", "n5"], "n1");
    expect(targets).toHaveLength(GOSSIP_FANOUT_K);
    expect(targets).not.toContain("n1");
  });

  it("rejects unsigned/unanchored gossip and reconciles partitioned vector clocks", () => {
    expect(
      isValidGossipEnvelope({ id: "m1", origin: "n1", vectorClock: { n1: 1 } }),
    ).toBe(false);
    expect(
      isValidGossipEnvelope({
        id: "m1",
        origin: "n1",
        vectorClock: { n1: 1 },
        anchoredProof: "sig:abc123",
      }),
    ).toBe(true);

    const local = { n1: 2, n2: 1 };
    const remote = { n1: 1, n2: 4, n3: 3 };
    expect(diffVectorClocks(local, remote)).toEqual(["n2", "n3"]);
    expect(mergeVectorClocks(local, remote)).toEqual({ n1: 2, n2: 4, n3: 3 });
  });
});
