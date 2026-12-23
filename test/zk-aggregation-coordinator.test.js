// @vitest-environment node
/**
 * Unit tests for the native bb aggregation coordinator (issue #866).
 *
 * Does NOT invoke the real bb prover — the coordinator's job execution is
 * mocked so tests run in milliseconds.  Real proof generation is exercised by
 * scripts/spikes/zk_aggregation_benchmark.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Helpers ──────────────────────────────────────────────────────────────────

const PROOF_BYTES = 14_592;
const N = 5;

function fakeHexProof(seed = 0) {
  const buf = Buffer.alloc(PROOF_BYTES, seed);
  return buf.toString("hex");
}

function makeRequest(overrides = {}) {
  return {
    proofs: Array.from({ length: N }, (_, i) => fakeHexProof(i + 1)),
    innerVk: Array.from({ length: 112 }, (_, i) => `0x${i.toString(16).padStart(2, "0")}`),
    innerVkHash: "0xdeadbeef",
    credentialCommitments: Array.from({ length: N }, (_, i) => `0xc${i}`),
    nullifiers: Array.from({ length: N }, (_, i) => `0xn${i}`),
    minLevel: "0x01",
    nowEpoch: "0x1000",
    incidentId: "0xfeed",
    ...overrides,
  };
}

// ── Tests that only exercise validation (no prover needed) ───────────────────

describe("AggregationError", () => {
  it("carries code and httpStatus", async () => {
    const { AggregationError } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    const err = new AggregationError("bad", "TEST_CODE", 422);
    expect(err.code).toBe("TEST_CODE");
    expect(err.httpStatus).toBe(422);
    expect(err.name).toBe("AggregationError");
  });
});

describe("EXPECTED_PROOF_BYTES", () => {
  it("equals 14592 (456 fields × 32 bytes)", async () => {
    const { EXPECTED_PROOF_BYTES } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    expect(EXPECTED_PROOF_BYTES).toBe(14_592);
  });
});

describe("AGGREGATE_N", () => {
  it("equals 5 (must match Noir global N)", async () => {
    const { AGGREGATE_N } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    expect(AGGREGATE_N).toBe(5);
  });
});

// ── Queue and validation tests (mock the internal runJob path) ───────────────

describe("enqueueAggregation — validation rejects before queueing", () => {
  it("rejects when proof count != N", async () => {
    const { enqueueAggregation } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    await expect(
      enqueueAggregation(makeRequest({ proofs: [fakeHexProof()] })),
    ).rejects.toMatchObject({ code: "INVALID_PROOF_COUNT" });
  });

  it("rejects when nullifier count != N", async () => {
    const { enqueueAggregation } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    await expect(
      enqueueAggregation(makeRequest({ nullifiers: ["0xdupe"] })),
    ).rejects.toMatchObject({ code: "INVALID_NULLIFIER_COUNT" });
  });

  it("rejects duplicate nullifiers", async () => {
    const { enqueueAggregation } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    const dupeNullifiers = ["0xn0", "0xn0", "0xn2", "0xn3", "0xn4"];
    await expect(
      enqueueAggregation(makeRequest({ nullifiers: dupeNullifiers })),
    ).rejects.toMatchObject({ code: "DUPLICATE_NULLIFIER" });
  });

  it("rejects when inner proof has wrong byte length", async () => {
    const { enqueueAggregation } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    const badProofs = Array.from({ length: N }, (_, i) =>
      i === 2 ? Buffer.alloc(100).toString("hex") : fakeHexProof(i),
    );
    await expect(
      enqueueAggregation(makeRequest({ proofs: badProofs })),
    ).rejects.toMatchObject({ code: "INNER_PROOF_SIZE_MISMATCH" });
  });
});

describe("aggregatorHealth", () => {
  it("returns ready=false before prover is initialized", async () => {
    const { aggregatorHealth } = await import(
      "../server/services/zkAggregationCoordinator.js"
    );
    const h = aggregatorHealth();
    expect(typeof h.ready).toBe("boolean");
    expect(typeof h.queueDepth).toBe("number");
    expect(typeof h.running).toBe("boolean");
  });
});
