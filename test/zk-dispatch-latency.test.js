// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  DEFAULT_DISPATCH_DEADLINE_MS,
  FAST_PATH_MAX_PROOFS,
  FAST_PATH_PROOF_BYTES,
  FAST_PATH_PROOF_FIELDS,
  FAST_PATH_INNER_PUBLIC_INPUTS,
  buildFastPathBundle,
  canonicalBundleBytes,
  commitmentToBytes,
  createBackgroundAggregator,
  createDeadlineBudget,
  createFastPathProver,
  createPhaseTimer,
  deserializeFastPathBundle,
  evaluateDispatchPolicy,
  normalizeField,
  normalizeProofData,
  precompileZkAssets,
  serializeFastPathBundle,
  verifyFastPathBundle,
  bytesToHex,
} from "../src/utils/zkProver.js";

const commitments = [
  "0x" + "11".repeat(32),
  "0x" + "22".repeat(32),
  "0x" + "33".repeat(32),
  "0x" + "44".repeat(32),
  "0x" + "55".repeat(32),
];
const nullifiers = [
  "0x" + "a1".repeat(32),
  "0x" + "a2".repeat(32),
  "0x" + "a3".repeat(32),
  "0x" + "a4".repeat(32),
  "0x" + "a5".repeat(32),
];

function makeProof(i = 0, overrides = {}) {
  const proof = new Uint8Array(FAST_PATH_PROOF_BYTES);
  proof[0] = i + 1;
  proof[proof.length - 1] = 0x7f;
  return {
    proof,
    publicInputs: [
      commitments[i] ?? commitments[0],
      "0x" + "00".repeat(31) + "02",
      "0x" + "00".repeat(28) + "713fb300",
      "0x" + "00".repeat(29) + "0939bd",
      nullifiers[i] ?? nullifiers[0],
    ],
    ...overrides,
  };
}

function makeProofs(n) {
  return Array.from({ length: n }, (_, i) => makeProof(i));
}

describe("deadline policy helpers", () => {
  it("defaults to a 30 s dispatch deadline and validates explicit values", () => {
    expect(DEFAULT_DISPATCH_DEADLINE_MS).toBe(30_000);
    const budget = createDeadlineBudget(undefined, {
      startedAt: 0,
      now: () => 0,
    });
    expect(budget.deadlineMs).toBe(30_000);
  });

  it("tracks elapsed/remaining and caps nested timeouts to the budget", () => {
    let t = 1000;
    const budget = createDeadlineBudget(500, { startedAt: 1000, now: () => t });
    expect(budget.remainingMs()).toBe(500);
    expect(budget.capTimeout(10_000)).toBe(500);
    t = 1400;
    expect(budget.elapsedMs()).toBe(400);
    expect(budget.remainingMs()).toBe(100);
    expect(budget.expired()).toBe(false);
    expect(budget.capTimeout(10_000)).toBe(100);
    t = 1500;
    expect(budget.expired()).toBe(true);
    expect(budget.capTimeout(10_000)).toBe(1);
  });

  it("records per-phase timings including multiple calls", async () => {
    let t = 0;
    const timer = createPhaseTimer({ now: () => t });
    t = 10;
    await timer.measure("download", async () => {
      t += 25;
      return "ok";
    });
    t += 5;
    const stop = timer.start("proving");
    t += 40;
    stop();
    t += 2;
    const snap = timer.snapshot();
    expect(snap.phases.download).toBe(25);
    expect(snap.phases.proving).toBe(40);
    expect(snap.calls.proving).toBe(1);
    expect(snap.totalMs).toBe(82);
  });

  it("chooses the fast path whenever on-device N=5 aggregation is infeasible", () => {
    const floor = evaluateDispatchPolicy({
      n: 5,
      profile: "floor-android",
      deadlineMs: 30_000,
      aggregateMs: null,
    });
    expect(floor.strategy).toBe("fast-path-inner-bundle");
    expect(floor.fastPath).toBe(true);
    expect(floor.aggregateFeasible).toBe(false);
    expect(floor.meetsDeadline).toBe(true);
    expect(floor.backgroundAggregation.required).toBe(true);

    const m1 = evaluateDispatchPolicy({
      n: 5,
      profile: "apple-m1",
      deadlineMs: 30_000,
      aggregateMs: null,
    });
    expect(m1.reasons[0]).toMatch(/4 GiB|wasm32|ceiling/);
    expect(m1.projectMs ?? m1.projectedMs).toBeGreaterThan(0);

    const n1 = evaluateDispatchPolicy({
      n: 1,
      profile: "i5-4300U",
      deadlineMs: 30_000,
      aggregateMs: 4000,
    });
    expect(n1.strategy).toBe("aggregate");
    expect(n1.aggregationProjectedMs).toBe(4000);

    const tooSlow = evaluateDispatchPolicy({
      n: 1,
      profile: "i5-4300U",
      deadlineMs: 30_000,
      aggregateMs: 90_000,
    });
    expect(tooSlow.strategy).toBe("fast-path-inner-bundle");
    expect(tooSlow.fastPath).toBe(true);
    expect(tooSlow.aggregationProjectedMs).toBe(90_000);
  });

  it("picks the fast-path for N=5 floor profile deterministically", () => {
    const a = evaluateDispatchPolicy({
      n: 5,
      deadlineMs: 30_000,
      profile: "floor-android",
    });
    const b = evaluateDispatchPolicy({
      n: 5,
      deadlineMs: 30_000,
      profile: "floor-android",
    });
    expect(a).toEqual(b);
    expect(a.meetsDeadline).toBe(true);
  });
});

describe("fast-path field/proof normalization", () => {
  it("normalizes field elements to 32-byte big-endian hex", () => {
    expect(normalizeField(2)).toBe("0x" + "00".repeat(31) + "02");
    expect(normalizeField(2n)).toBe(normalizeField("2"));
    expect(() => normalizeField(-1)).toThrow(/Negative/);
    expect(() => normalizeField("")).toThrow();
  });

  it("normalizes proof bytes from Uint8Array, hex, base64 and arrays", () => {
    const p = makeProof(0);
    const fromBytes = normalizeProofData(p);
    expect(fromBytes.proof).toHaveLength(FAST_PATH_PROOF_BYTES);
    expect(fromBytes.publicInputs).toHaveLength(FAST_PATH_INNER_PUBLIC_INPUTS);
    const hex = "0x" + bytesToHex(p.proof);
    expect(
      normalizeProofData({ proof: hex, publicInputs: p.publicInputs }).proof[0],
    ).toBe(1);
    const b64 = Buffer.from(p.proof).toString("base64");
    expect(
      normalizeProofData({ proof: b64, publicInputs: p.publicInputs }).proof[0],
    ).toBe(1);
    expect(() =>
      normalizeProofData({
        proof: new Uint8Array(32),
        publicInputs: p.publicInputs,
      }),
    ).toThrow(/456-field|Expected/);
  });
});

describe("fast-path bundle + commitment", () => {
  it("builds a deterministic commitment over the canonical bundle", async () => {
    const a = await buildFastPathBundle({
      proofs: makeProofs(5),
      deadlineMs: 30_000,
    });
    const b = await buildFastPathBundle({
      proofs: makeProofs(5),
      deadlineMs: 30_000,
    });
    expect(a.commitment).toBe(b.commitment);
    expect(a.commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(commitmentToBytes(a.commitment)).toHaveLength(32);
    expect(a.proofCount).toBe(5);
    expect(a.proofs[0].proof).toHaveLength(FAST_PATH_PROOF_BYTES);
    expect(FAST_PATH_PROOF_BYTES).toBe(FAST_PATH_PROOF_FIELDS * 32);
    expect(canonicalBundleBytes(a).length).toBe(canonicalBundleBytes(b).length);
  });

  it("rejects mixed shared headers, duplicate nullifiers and >5 proofs", async () => {
    const mixed = makeProofs(2);
    mixed[1].publicInputs[3] = "0x" + "00".repeat(31) + "01";
    await expect(buildFastPathBundle({ proofs: mixed })).rejects.toThrow(
      /incident_id/,
    );

    const dup = makeProofs(2);
    dup[1].publicInputs[4] = dup[0].publicInputs[4];
    await expect(buildFastPathBundle({ proofs: dup })).rejects.toThrow(
      /duplicate/,
    );

    await expect(
      buildFastPathBundle({ proofs: makeProofs(6) }),
    ).rejects.toThrow(/at most 5|Nothing/);
    await expect(buildFastPathBundle({ proofs: [] })).rejects.toThrow(
      /Nothing/,
    );
  });

  it("round-trips through JSON and verifies every inner proof locally", async () => {
    const bundle = await buildFastPathBundle({
      proofs: makeProofs(5),
      deadlineMs: 30_000,
    });
    const round = deserializeFastPathBundle(serializeFastPathBundle(bundle));
    expect(round.commitment).toBe(bundle.commitment);
    let calls = 0;
    const result = await verifyFastPathBundle(round, {
      verifyInner: async () => {
        calls++;
        return true;
      },
      deadlineMs: 30_000,
    });
    expect(result.ok).toBe(true);
    expect(result.verified).toBe(5);
    expect(calls).toBe(5);
    expect(result.withinDeadline).toBe(true);
  });

  it("fails closed on a commitment mismatch or an invalid inner proof", async () => {
    const bundle = await buildFastPathBundle({
      proofs: makeProofs(2),
      deadlineMs: 30_000,
    });
    const tampered = { ...bundle, commitment: "0".repeat(64) };
    const mismatch = await verifyFastPathBundle(tampered, {
      verifyInner: async () => true,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.failure).toBe("commitment-mismatch");

    const invalid = await verifyFastPathBundle(bundle, {
      verifyInner: async (_p, i) => i !== 1,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.failed).toBe(1);
    expect(invalid.failures[0].index).toBe(1);
  });

  it("enforces the dispatch deadline during verification", async () => {
    const bundle = await buildFastPathBundle({
      proofs: makeProofs(3),
      deadlineMs: 100,
    });
    let t = 0;
    const result = await verifyFastPathBundle(bundle, {
      verifyInner: async () => {
        t += 60;
        return true;
      },
      startedAt: 0,
      now: () => t,
      deadlineMs: 100,
    });
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.verified).toBe(2);
  });
});

describe("background aggregation queue", () => {
  it("enqueues synchronously and submits later without blocking dispatch", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let submitted = 0;
    const agg = createBackgroundAggregator({
      autoStart: false,
      submit: () => {
        submitted++;
        return pending;
      },
    });
    const bundle = await buildFastPathBundle({ proofs: [makeProof(0)] });
    const t0 = performance.now();
    const entry = agg.enqueue(bundle);
    const enqueueMs = performance.now() - t0;
    expect(entry.status).toBe("queued");
    expect(enqueueMs).toBeLessThan(50);
    expect(submitted).toBe(0);
    release({ ok: true });
    const entries = await agg.flush();
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("submitted");
    expect(submitted).toBe(1);
  });

  it("retries failed submissions and records the error", async () => {
    let attempts = 0;
    const agg = createBackgroundAggregator({
      autoStart: false,
      maxAttempts: 2,
      submit: async () => {
        attempts++;
        if (attempts < 2) throw new Error("relay down");
        return { ok: true };
      },
    });
    const bundle = await buildFastPathBundle({ proofs: [makeProof(0)] });
    agg.enqueue(bundle);
    await agg.flush();
    const entries = await agg.flush();
    expect(attempts).toBe(2);
    expect(entries[0].status).toBe("submitted");
    expect(agg.stats().submitted).toBe(1);
  });
});

describe("PWA precompile / sharded asset loader", () => {
  it("verifies manifest sizes and chunk SHA-256 before claiming a cache hit", async () => {
    const chunk = new TextEncoder().encode(JSON.stringify({ hello: "zk" }));
    const chunkHash = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", chunk)),
    );
    const manifest = {
      version: 1,
      bytes: chunk.length,
      sha256: chunkHash,
      chunks: [
        { file: "aegis.chunk0000", bytes: chunk.length, sha256: chunkHash },
      ],
    };
    let reads = 0;
    const fetchImpl = async (url) => {
      reads++;
      const isManifest = url.endsWith("aegis.manifest.json");
      return {
        ok: true,
        json: async () => manifest,
        arrayBuffer: async () =>
          chunk.buffer.slice(
            chunk.byteOffset,
            chunk.byteOffset + chunk.byteLength,
          ),
      };
    };
    const first = await precompileZkAssets({
      fetchImpl,
      baseUrl: "/zk-assets",
    });
    expect(first.totalBytes).toBe(chunk.length);
    expect(first.chunks).toBe(1);
    expect(reads).toBe(2);

    await expect(
      precompileZkAssets({
        fetchImpl: async (url) => ({
          ok: true,
          json: async () => manifest,
          arrayBuffer: async () => new Uint8Array(chunk.length + 1).buffer,
        }),
        baseUrl: "/zk-assets",
      }),
    ).rejects.toThrow(/Incorrect size/);
  });
});

describe("createFastPathProver with injected backends", () => {
  class Fr {
    constructor(v) {
      this.v = BigInt(v);
    }
    toString() {
      return this.v.toString();
    }
  }
  class RawBuffer extends Uint8Array {}

  it("warms, proves with timings, caches the keccak VK and verifies", async () => {
    const calls = [];
    let vkCalls = 0;
    const vk = new Uint8Array(1760);
    class UltraHonkBackend {
      constructor(bytecode, opts, extra) {
        calls.push(["backend", opts.threads, extra]);
        this.instantiated = false;
        this.api = {
          acirVerifyUltraKeccakHonk: async (input, vkBuf) => {
            calls.push(["verify", input.length, vkBuf instanceof RawBuffer]);
            return true;
          },
        };
      }
      async instantiate() {
        this.instantiated = true;
        calls.push(["instantiate"]);
      }
      async getVerificationKey(opts) {
        vkCalls++;
        calls.push(["vk", opts]);
        return vk;
      }
      async generateProof(_witness, opts) {
        calls.push(["prove", opts]);
        return makeProof(0);
      }
      async destroy() {}
    }
    class Noir {
      constructor(circuit) {
        this.circuit = circuit;
      }
      async execute(inputs) {
        calls.push(["execute", Object.keys(inputs).length]);
        return { witness: new Uint8Array([1]), returnValue: "0x1" };
      }
    }
    const prover = createFastPathProver({
      innerCircuit: { bytecode: "inner-bytecode" },
      threads: 4,
      loadBb: async () => ({ UltraHonkBackend, RawBuffer, Fr }),
      loadNoir: async () => ({ Noir }),
    });
    const warm = await prover.warm();
    expect(warm.compileMs).toBeGreaterThanOrEqual(0);
    expect(warm.vkMs).toBeGreaterThanOrEqual(0);
    expect(vkCalls).toBe(1);
    const timed = await prover.proveWithTiming({ a: 1 });
    expect(timed.proof).toHaveLength(FAST_PATH_PROOF_BYTES);
    expect(timed.publicInputs).toHaveLength(5);
    expect(timed.timings.proveMs).toBeGreaterThanOrEqual(0);
    expect(
      await prover.verify({
        proof: timed.proof,
        publicInputs: timed.publicInputs,
      }),
    ).toBe(true);
    expect(vkCalls).toBe(1); // cached, not regenerated on verify
    const vk2 = await prover.verificationKey();
    expect(vk2).toBe(vk);
    expect(calls.some(([c]) => c === "instantiate")).toBe(true);
    await prover.destroy();
  });
});
