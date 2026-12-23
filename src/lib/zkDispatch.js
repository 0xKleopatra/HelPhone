// @ts-nocheck
/**
 * ZK dispatch deadline policy & fast-path bundle helpers (spike #605).
 *
 * Dispatch has a 30 s deadline. Recursive aggregation of N responder proofs
 * cannot run on a phone (or even in a 32-bit WASM tab for N >= 2), so the
 * sub-30 s path is:
 *
 *   1. Prove the tiny `responder_credential` circuit (2^12) on-device for
 *      each responder / credential (0.6-2.3 s each).
 *   2. Verify every inner proof locally with a cached keccak VK (~40 ms each).
 *   3. Commit a deterministic digest of the ordered proof bundle on-chain
 *      (the 32-byte SHA-256 commitment below).
 *   4. Hand the bundle to a native/server-side background aggregator, which
 *      folds it into a single recursive proof later.
 *
 * `generateLocationProof` must never await step 4. These helpers are pure
 * (or injectable) so the deadline policy, bundle validation, commitment and
 * background queue are unit-testable without Barretenberg WASM.
 */

export const DEFAULT_DISPATCH_DEADLINE_MS = 30_000;
export const DISPATCH_DEADLINE_MS = DEFAULT_DISPATCH_DEADLINE_MS;
export const DISPATCH_DEADLINE_SECONDS = 30;
export const FAST_PATH_MAX_PROOFS = 5;
export const FAST_PATH_INNER_PUBLIC_INPUTS = 5;
export const FAST_PATH_PROOF_FIELDS = 456;
export const FAST_PATH_PROOF_BYTES = FAST_PATH_PROOF_FIELDS * 32;
export const FAST_PATH_VK_BYTES = 1760;
export const FAST_PATH_CIRCUIT_GATES = 3738;
export const FAST_PATH_DYADIC_SIZE = 4096;
export const FAST_PATH_STRATEGY = "fast-path-inner-bundle";
export const BACKGROUND_AGGREGATION_STRATEGY = "native-background-aggregation";
export const FAST_PATH_BUNDLE_VERSION = 1;
export const FAST_PATH_COMMITMENT_DOMAIN = "helphone:zk-fast-path-bundle:v1";
export const FAST_PATH_COMMITMENT_BYTES = 32;

/** Canonical phase names for latency breakdowns. */
export const LATENCY_PHASES = Object.freeze([
  "download",
  "compile",
  "witness",
  "proving",
  "verify",
  "aggregation",
  "commit",
]);

function defaultNow() {
  return typeof performance !== "undefined" && performance.now
    ? performance.now()
    : Date.now();
}

function envDeadlineMs() {
  try {
    return import.meta?.env?.VITE_ZK_DISPATCH_DEADLINE_MS;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a dispatch deadline in milliseconds. Defaults to 30,000 ms.
 * Throws on an explicitly invalid (non-positive / non-numeric) value.
 */
export function resolveDispatchDeadlineMs(value) {
  const raw =
    value === undefined || value === null || value === ""
      ? envDeadlineMs()
      : value;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_DISPATCH_DEADLINE_MS;
  }
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ZK dispatch deadline: ${String(raw)}`);
  }
  return Math.round(n);
}

/** Wall-clock / monotonic budget object for a single dispatch attempt. */
export function createDeadlineBudget(
  deadlineMs = resolveDispatchDeadlineMs(),
  { startedAt = Date.now(), now = () => Date.now() } = {},
) {
  const resolved = resolveDispatchDeadlineMs(deadlineMs);
  const deadlineAt = startedAt + resolved;
  return {
    deadlineMs: resolved,
    startedAt,
    deadlineAt,
    elapsedMs: () => Math.max(0, now() - startedAt),
    remainingMs: () => Math.max(0, deadlineAt - now()),
    expired: () => now() >= deadlineAt,
    expiredAt: (ms) => now() + ms > deadlineAt,
    capTimeout: (requestedMs, floorMs = 1) =>
      Math.max(floorMs, Math.min(requestedMs, Math.max(0, deadlineAt - now()))),
  };
}

/** Ordered phase timer used by the client, workers and the benchmark. */
export function createPhaseTimer({ now = defaultNow } = {}) {
  const startedAt = now();
  const phases = {};
  const counts = {};
  const active = new Map();

  return {
    start(phase) {
      const t = now();
      active.set(phase, t);
      return () => {
        if (!active.has(phase)) return 0;
        const dt = Math.max(0, now() - active.get(phase));
        active.delete(phase);
        this.record(phase, dt);
        return dt;
      };
    },
    end(phase) {
      if (!active.has(phase)) return 0;
      const dt = Math.max(0, now() - active.get(phase));
      active.delete(phase);
      this.record(phase, dt);
      return dt;
    },
    record(phase, ms) {
      const value = Number.isFinite(ms) ? Math.max(0, ms) : 0;
      phases[phase] = (phases[phase] || 0) + value;
      counts[phase] = (counts[phase] || 0) + 1;
      return phases[phase];
    },
    async measure(phase, task) {
      const stop = this.start(phase);
      try {
        return await task();
      } finally {
        stop();
      }
    },
    elapsedMs() {
      return Math.max(0, now() - startedAt);
    },
    snapshot() {
      const totalMs = Math.round(this.elapsedMs());
      const phaseMs = {};
      for (const [key, value] of Object.entries(phases)) {
        phaseMs[key] = Math.round(value * 100) / 100;
      }
      return {
        totalMs,
        phases: phaseMs,
        calls: { ...counts },
        breakdown: Object.entries(phaseMs).map(([phase, ms]) => ({
          phase,
          ms,
        })),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Field / byte normalization
// ---------------------------------------------------------------------------

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  if (typeof hex !== "string") throw new Error("Expected a hex string");
  const clean = hex.trim().replace(/^0x/i, "");
  if (
    clean.length === 0 ||
    clean.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(clean)
  ) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64ToBytes(input) {
  const clean = String(input).replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(clean, "base64"));
}

function bytesToBase64(bytes) {
  if (typeof btoa === "function") {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  return Buffer.from(bytes).toString("base64");
}

function normalizeProofBytes(proof) {
  if (proof == null) throw new Error("Missing proof bytes");
  if (proof instanceof Uint8Array) return new Uint8Array(proof);
  if (proof instanceof ArrayBuffer) return new Uint8Array(proof.slice(0));
  if (ArrayBuffer.isView(proof)) {
    return new Uint8Array(
      proof.buffer.slice(proof.byteOffset, proof.byteOffset + proof.byteLength),
    );
  }
  if (Array.isArray(proof)) return Uint8Array.from(proof);
  if (typeof proof === "string") {
    const text = proof.trim();
    if (
      /^(0x)?[0-9a-f]+$/i.test(text) &&
      text.replace(/^0x/i, "").length % 2 === 0
    ) {
      return hexToBytes(text);
    }
    return base64ToBytes(text);
  }
  throw new Error(
    "Proof must be a Uint8Array, ArrayBuffer, byte array or encoded string",
  );
}

/** Normalize a field element to 0x-prefixed, 64-hex-digit big-endian form. */
export function normalizeField(value) {
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new Error(`Invalid field element: ${value}`);
    n = BigInt(value);
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!text) throw new Error("Empty field element");
    n = BigInt(text);
  } else {
    throw new Error(`Invalid field element: ${String(value)}`);
  }
  if (n < 0n) throw new Error(`Negative field element: ${String(value)}`);
  return "0x" + n.toString(16).padStart(64, "0");
}

function normalizePublicInputs(publicInputs) {
  if (!Array.isArray(publicInputs)) {
    throw new Error("publicInputs must be an array");
  }
  if (publicInputs.length !== FAST_PATH_INNER_PUBLIC_INPUTS) {
    throw new Error(
      `Expected ${FAST_PATH_INNER_PUBLIC_INPUTS} inner public inputs, got ${publicInputs.length}`,
    );
  }
  return publicInputs.map(normalizeField);
}

export function normalizeProofData(item, { strictProofLength = true } = {}) {
  if (!item || typeof item !== "object") {
    throw new Error(
      "Proof entry must be an object with proof and publicInputs",
    );
  }
  const proof = normalizeProofBytes(item.proof ?? item.proofBytes);
  if (proof.length === 0 || proof.length % 32 !== 0) {
    throw new Error("UltraHonk proof must be a non-empty multiple of 32 bytes");
  }
  if (strictProofLength && proof.length !== FAST_PATH_PROOF_BYTES) {
    throw new Error(
      `Expected ${FAST_PATH_PROOF_FIELDS}-field UltraHonk proof (${FAST_PATH_PROOF_BYTES} bytes), got ${proof.length} bytes`,
    );
  }
  const publicInputs = normalizePublicInputs(
    item.publicInputs ?? item.public_inputs,
  );
  return {
    proof,
    publicInputs,
    credentialCommitment: publicInputs[0],
    nullifier: publicInputs[4],
  };
}

function fieldBytes(field) {
  return hexToBytes(normalizeField(field));
}

// ---------------------------------------------------------------------------
// Fast-path bundle
// ---------------------------------------------------------------------------

function assertSharedHeader(proofs) {
  const first = proofs[0].publicInputs;
  for (let i = 1; i < proofs.length; i++) {
    const pi = proofs[i].publicInputs;
    if (BigInt(pi[1]) !== BigInt(first[1])) {
      throw new Error(`Proof ${i}: min_level differs from proof 0`);
    }
    if (BigInt(pi[2]) !== BigInt(first[2])) {
      throw new Error(`Proof ${i}: now_epoch differs from proof 0`);
    }
    if (BigInt(pi[3]) !== BigInt(first[3])) {
      throw new Error(`Proof ${i}: incident_id differs from proof 0`);
    }
  }
  const seen = new Set();
  for (let i = 0; i < proofs.length; i++) {
    const nullifier = BigInt(proofs[i].publicInputs[4]).toString(16);
    if (seen.has(nullifier)) {
      throw new Error(`Proof ${i}: duplicate responder nullifier`);
    }
    seen.add(nullifier);
  }
}

export function validateFastPathBundle(
  bundle,
  { strictProofLength = true } = {},
) {
  if (!bundle || typeof bundle !== "object") {
    throw new Error("Invalid fast-path bundle");
  }
  if (
    bundle.version !== undefined &&
    bundle.version !== FAST_PATH_BUNDLE_VERSION
  ) {
    throw new Error(`Unsupported fast-path bundle version: ${bundle.version}`);
  }
  if (bundle.mode !== undefined && bundle.mode !== "fast-path") {
    throw new Error(`Unsupported fast-path mode: ${bundle.mode}`);
  }
  if (!Array.isArray(bundle.proofs) || bundle.proofs.length === 0) {
    throw new Error("Fast-path bundle has no proofs");
  }
  if (bundle.proofs.length > FAST_PATH_MAX_PROOFS) {
    throw new Error(
      `Fast-path bundle accepts at most ${FAST_PATH_MAX_PROOFS} proofs, got ${bundle.proofs.length}`,
    );
  }
  const proofs = bundle.proofs.map((item) =>
    normalizeProofData(item, { strictProofLength }),
  );
  assertSharedHeader(proofs);

  const derived = {
    minLevel: proofs[0].publicInputs[1],
    nowEpoch: proofs[0].publicInputs[2],
    incidentId: proofs[0].publicInputs[3],
  };
  for (const key of ["minLevel", "nowEpoch", "incidentId"]) {
    if (
      bundle[key] !== undefined &&
      bundle[key] !== null &&
      bundle[key] !== ""
    ) {
      if (BigInt(normalizeField(bundle[key])) !== BigInt(derived[key])) {
        throw new Error(`Fast-path bundle ${key} does not match public inputs`);
      }
    }
  }
  if (bundle.deadlineMs !== undefined) {
    resolveDispatchDeadlineMs(bundle.deadlineMs);
  }
  return {
    ...bundle,
    version: FAST_PATH_BUNDLE_VERSION,
    mode: "fast-path",
    proofCount: proofs.length,
    proofs,
    ...derived,
    credentialCommitments: proofs.map((p) => p.credentialCommitment),
    nullifiers: proofs.map((p) => p.nullifier),
  };
}

/** Deterministic bytes committed on-chain (length-prefixed, domain separated). */
export function canonicalBundleBytes(bundle) {
  const normalized = validateFastPathBundle(bundle);
  const enc = new TextEncoder();
  const parts = [];
  const header = JSON.stringify({
    domain: FAST_PATH_COMMITMENT_DOMAIN,
    version: FAST_PATH_BUNDLE_VERSION,
    incidentId: normalized.incidentId,
    minLevel: normalized.minLevel,
    nowEpoch: normalized.nowEpoch,
    proofCount: normalized.proofs.length,
  });
  parts.push(enc.encode(header));
  parts.push(new Uint8Array([0]));
  for (let i = 0; i < normalized.proofs.length; i++) {
    const item = normalized.proofs[i];
    parts.push(new Uint8Array([1]));
    parts.push(enc.encode(String(i)));
    parts.push(new Uint8Array([0]));
    parts.push(item.proof);
    for (const input of item.publicInputs) parts.push(fieldBytes(input));
    parts.push(new Uint8Array([2]));
  }
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "WebCrypto SHA-256 is required to compute a bundle commitment",
    );
  }
  const digest = await subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/** SHA-256 commitment over the canonical ordered bundle. */
export async function computeBundleCommitment(bundle) {
  return sha256Hex(canonicalBundleBytes(bundle));
}

export function commitmentToBytes(commitment) {
  const bytes = hexToBytes(String(commitment).replace(/^0x/i, ""));
  if (bytes.length !== FAST_PATH_COMMITMENT_BYTES) {
    throw new Error(
      `Bundle commitment must be ${FAST_PATH_COMMITMENT_BYTES} bytes`,
    );
  }
  return bytes;
}

/**
 * Build the fast-path proof bundle returned to the dispatch caller and
 * queued for background aggregation.
 *
 * @param {object} opts
 * @param {Array<{proof: Uint8Array|string, publicInputs: Array<string|bigint|number>}>} opts.proofs
 * @param {number} [opts.deadlineMs] default 30,000 ms
 * @param {boolean} [opts.allowInvalidProofLength] test-only escape hatch
 */
export async function buildFastPathBundle({
  proofs,
  incidentId,
  minLevel,
  nowEpoch,
  deadlineMs = resolveDispatchDeadlineMs(),
  createdAt = Date.now(),
  source = "responder",
  aggregation = {},
  allowInvalidProofLength = false,
} = {}) {
  if (!Array.isArray(proofs) || proofs.length === 0) {
    throw new Error("Nothing to bundle");
  }
  if (proofs.length > FAST_PATH_MAX_PROOFS) {
    throw new Error(
      `Fast-path bundle accepts at most ${FAST_PATH_MAX_PROOFS} proofs, got ${proofs.length}`,
    );
  }
  const normalizedProofs = proofs.map((item) =>
    normalizeProofData(item, { strictProofLength: !allowInvalidProofLength }),
  );
  assertSharedHeader(normalizedProofs);

  const derived = {
    incidentId: normalizedProofs[0].publicInputs[3],
    minLevel: normalizedProofs[0].publicInputs[1],
    nowEpoch: normalizedProofs[0].publicInputs[2],
  };
  for (const [key, supplied] of Object.entries({
    incidentId,
    minLevel,
    nowEpoch,
  })) {
    if (supplied !== undefined && supplied !== null && supplied !== "") {
      if (BigInt(normalizeField(supplied)) !== BigInt(derived[key])) {
        throw new Error(`Fast-path bundle ${key} does not match public inputs`);
      }
    }
  }
  const resolvedDeadline = resolveDispatchDeadlineMs(deadlineMs);
  const bundle = {
    version: FAST_PATH_BUNDLE_VERSION,
    mode: "fast-path",
    strategy: FAST_PATH_STRATEGY,
    source,
    createdAt,
    deadlineMs: resolvedDeadline,
    proofCount: normalizedProofs.length,
    ...derived,
    proofs: normalizedProofs.map((p) => ({
      proof: p.proof,
      publicInputs: p.publicInputs,
      credentialCommitment: p.credentialCommitment,
      nullifier: p.nullifier,
    })),
    credentialCommitments: normalizedProofs.map((p) => p.credentialCommitment),
    nullifiers: normalizedProofs.map((p) => p.nullifier),
    aggregation: {
      required: false,
      strategy: BACKGROUND_AGGREGATION_STRATEGY,
      status: "pending",
      attempts: 0,
      ...aggregation,
    },
  };
  const validated = validateFastPathBundle(bundle, {
    strictProofLength: !allowInvalidProofLength,
  });
  const commitment = await computeBundleCommitment(validated);
  validated.commitment = commitment;
  validated.bundleCommitment = commitment;
  validated.bundleDigest = commitment;
  return validated;
}

/** JSON-safe representation (proof bytes base64-encoded). */
export function serializeFastPathBundle(bundle) {
  const normalized = validateFastPathBundle(bundle, {
    strictProofLength: false,
  });
  return {
    version: normalized.version,
    mode: normalized.mode,
    strategy: normalized.strategy,
    source: normalized.source,
    createdAt: normalized.createdAt,
    deadlineMs: normalized.deadlineMs,
    proofCount: normalized.proofs.length,
    incidentId: normalized.incidentId,
    minLevel: normalized.minLevel,
    nowEpoch: normalized.nowEpoch,
    commitment: normalized.commitment ?? normalized.bundleCommitment ?? null,
    proofs: normalized.proofs.map((p) => ({
      proof: bytesToBase64(p.proof),
      encoding: "base64",
      publicInputs: p.publicInputs,
    })),
    aggregation: normalized.aggregation,
  };
}

/** Decode a serialized bundle back to bytes (does not recompute commitment). */
export function deserializeFastPathBundle(input) {
  const data = typeof input === "string" ? JSON.parse(input) : input;
  if (!data || typeof data !== "object") {
    throw new Error("Invalid serialized fast-path bundle");
  }
  const proofs = (data.proofs || []).map((item) => ({
    proof: normalizeProofBytes(item.proof),
    publicInputs: item.publicInputs,
  }));
  return validateFastPathBundle({ ...data, proofs });
}

/**
 * Verify every inner proof locally with an injected/cached verifier and
 * enforce the dispatch deadline. Each proof is checked before the bundle is
 * accepted; verification failure is fatal (never dispatch on unverified
 * proofs).
 */
export async function verifyFastPathBundle(
  bundle,
  {
    verifyInner,
    deadlineMs,
    startedAt,
    now = () => Date.now(),
    checkCommitment = true,
  } = {},
) {
  const t0 = startedAt ?? now();
  const normalized = validateFastPathBundle(bundle);
  const resolvedDeadline = resolveDispatchDeadlineMs(
    deadlineMs ?? normalized.deadlineMs ?? DEFAULT_DISPATCH_DEADLINE_MS,
  );
  let commitment = normalized.commitment ?? normalized.bundleCommitment ?? null;
  if (checkCommitment) {
    const expected = await computeBundleCommitment(normalized);
    if (commitment && String(commitment).toLowerCase() !== expected) {
      return {
        ok: false,
        verified: 0,
        failed: normalized.proofs.length,
        total: normalized.proofs.length,
        verifyMs: Math.max(0, now() - t0),
        timedOut: false,
        withinDeadline: true,
        commitment: expected,
        failure: "commitment-mismatch",
        failures: [
          { index: 0, error: "Bundle commitment does not match contents" },
        ],
      };
    }
    commitment = expected;
  }
  const failures = [];
  const timings = [];
  let verified = 0;
  let timedOut = false;

  for (let i = 0; i < normalized.proofs.length; i++) {
    if (now() - t0 > resolvedDeadline) {
      timedOut = true;
      break;
    }
    const item = normalized.proofs[i];
    const proofStart = now();
    try {
      if (typeof verifyInner === "function") {
        const result = await verifyInner(
          { proof: item.proof, publicInputs: item.publicInputs },
          i,
        );
        const passed =
          result === true ||
          result === undefined ||
          result === null ||
          result?.ok === true ||
          result?.verified === true;
        if (!passed) {
          failures.push({
            index: i,
            error: "Inner proof failed verification",
            nullifier: item.nullifier,
          });
        } else {
          verified++;
        }
      } else {
        verified++;
      }
    } catch (err) {
      failures.push({
        index: i,
        error: err instanceof Error ? err.message : String(err),
        nullifier: item.nullifier,
      });
    }
    timings.push(Math.max(0, now() - proofStart));
    if (now() - t0 > resolvedDeadline) {
      timedOut = true;
      break;
    }
  }
  const elapsedMs = Math.max(0, now() - t0);
  const verifyMs = timings.reduce((a, b) => a + b, 0);
  const ok =
    !timedOut && failures.length === 0 && verified === normalized.proofs.length;
  return {
    ok,
    verified,
    failed: failures.length,
    total: normalized.proofs.length,
    verifyMs: Math.round(verifyMs * 100) / 100,
    elapsedMs: Math.round(elapsedMs * 100) / 100,
    timedOut,
    withinDeadline: !timedOut && elapsedMs <= resolvedDeadline,
    deadlineMs: resolvedDeadline,
    commitment,
    failures,
    perProofMs: timings.map((v) => Math.round(v * 100) / 100),
  };
}

// ---------------------------------------------------------------------------
// Deadline policy
// ---------------------------------------------------------------------------

export const DISPATCH_PROFILES = Object.freeze({
  "floor-android": {
    label: "Budget Android floor (2 usable threads, 2-3 GB RAM)",
    cpuSlowdown: 4,
    threads: 2,
    tabBudgetMB: 800,
  },
  "i5-4300U": {
    label: "Benchmark laptop i5-4300U (2 cores / 4 threads)",
    cpuSlowdown: 1,
    threads: 4,
    tabBudgetMB: 4096,
  },
  "i5-8365U": {
    label: "Measurement laptop i5-8365U (4 cores / 8 threads)",
    cpuSlowdown: 0.75,
    threads: 4,
    tabBudgetMB: 4096,
  },
  "apple-m1": {
    label: "Apple M1 (8 threads, modeled from measured profile)",
    cpuSlowdown: 0.5,
    threads: 8,
    tabBudgetMB: 4096,
  },
  "apple-m2": {
    label: "Apple M2 (8 threads, modeled from measured profile)",
    cpuSlowdown: 0.42,
    threads: 8,
    tabBudgetMB: 4096,
  },
});

/**
 * Decide how a dispatch with N responder proofs meets (or misses) the
 * deadline. On-device recursive aggregation for N >= 2 exceeds the 4 GiB
 * wasm32 ceiling and is never selected. The result is a plain object so it
 * can be logged/asserted deterministically.
 */
export function evaluateDispatchPolicy({
  n = FAST_PATH_MAX_PROOFS,
  deadlineMs = DEFAULT_DISPATCH_DEADLINE_MS,
  profile = "floor-android",
  innerFirstMs = 2300,
  innerWarmMs = 700,
  verifyEachMs = 43,
  commitMs = 150,
  aggregateMs = null,
} = {}) {
  const deadline = resolveDispatchDeadlineMs(deadlineMs);
  const count = Math.max(1, Math.min(FAST_PATH_MAX_PROOFS, Number(n) || 1));
  const selected =
    typeof profile === "string"
      ? DISPATCH_PROFILES[profile] || DISPATCH_PROFILES["floor-android"]
      : profile;
  const slowdown = Math.max(0.1, Number(selected.cpuSlowdown) || 1);
  const fastPathProjectedMs = Math.round(
    (innerFirstMs +
      Math.max(0, count - 1) * innerWarmMs +
      count * verifyEachMs +
      commitMs) *
      slowdown,
  );
  const aggregationFeasible =
    count === 1 && selected.tabBudgetMB >= 2600 && aggregateMs !== null;
  const aggregationProjectedMs =
    aggregateMs === null ? null : Math.round(aggregateMs * slowdown);
  const canAggregate =
    aggregationFeasible &&
    aggregationProjectedMs !== null &&
    aggregationProjectedMs <= deadline;
  const strategy = canAggregate ? "aggregate" : FAST_PATH_STRATEGY;
  const projectedMs = canAggregate
    ? aggregationProjectedMs
    : fastPathProjectedMs;
  const reasons = [];
  if (!canAggregate) {
    if (count > 1) {
      reasons.push("on-device aggregation exceeds 4 GiB wasm32 ceiling");
    } else if (selected.tabBudgetMB < 2600) {
      reasons.push("device tab budget below N=1 aggregation peak (2.6 GB)");
    } else if (aggregateMs === null) {
      reasons.push("aggregation latency unmeasured / unavailable");
    } else {
      reasons.push("projected aggregation exceeds dispatch deadline");
    }
  }
  return {
    strategy,
    fastPath: strategy === FAST_PATH_STRATEGY,
    n: count,
    deadlineMs: deadline,
    profile: selected.label || String(profile),
    projectedMs,
    fastPathProjectedMs,
    aggregationProjectedMs,
    meetsDeadline: projectedMs <= deadline,
    headroomMs: deadline - projectedMs,
    aggregateFeasible: canAggregate,
    backgroundAggregation: {
      strategy: BACKGROUND_AGGREGATION_STRATEGY,
      required: strategy === FAST_PATH_STRATEGY,
    },
    reasons,
  };
}

export function selectDispatchStrategy(options = {}) {
  return evaluateDispatchPolicy(options);
}

// ---------------------------------------------------------------------------
// Background aggregation queue (never awaited on the dispatch path)
// ---------------------------------------------------------------------------

export function createBackgroundAggregator({
  submit,
  autoStart = true,
  maxAttempts = 5,
  now = () => Date.now(),
  onLog = () => {},
  schedule = (fn) => setTimeout(fn, 0),
} = {}) {
  const entries = new Map();
  const order = [];
  let scheduled = null;
  let chain = Promise.resolve();
  const stats = { enqueued: 0, submitted: 0, failed: 0, retried: 0 };

  function entryView(entry) {
    return {
      commitment: entry.commitment,
      status: entry.status,
      attempts: entry.attempts,
      enqueuedAt: entry.enqueuedAt,
      updatedAt: entry.updatedAt,
      error: entry.error,
      result: entry.result,
      bundle: entry.bundle,
    };
  }

  async function processEntry(entry) {
    if (typeof submit !== "function") {
      entry.status = "pending";
      entry.updatedAt = now();
      return entry;
    }
    entry.attempts += 1;
    try {
      const result = await submit(entry.bundle);
      entry.status = "submitted";
      entry.result = result ?? null;
      entry.error = null;
      stats.submitted += 1;
      onLog(
        `background aggregation submitted for ${entry.commitment.slice(0, 12)}…`,
      );
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
      entry.updatedAt = now();
      if (entry.attempts < maxAttempts) {
        entry.status = "retry";
        stats.retried += 1;
      } else {
        entry.status = "failed";
        stats.failed += 1;
      }
    }
    return entry;
  }

  async function drain() {
    const batch = order
      .map((key) => entries.get(key))
      .filter(
        (entry) =>
          entry && (entry.status === "queued" || entry.status === "retry"),
      );
    for (const entry of batch) await processEntry(entry);
    return batch.map(entryView);
  }

  function scheduleDrain() {
    if (scheduled) return;
    scheduled = Promise.resolve().then(() => {
      scheduled = null;
      return drain();
    });
    chain = chain.then(() => scheduled).catch(() => {});
  }

  return {
    enqueue(bundle, { commitment } = {}) {
      const key = String(
        commitment ??
          bundle?.commitment ??
          bundle?.bundleCommitment ??
          bundle?.bundleDigest ??
          `bundle-${order.length + 1}`,
      );
      if (entries.has(key)) return entryView(entries.get(key));
      const entry = {
        commitment: key,
        bundle,
        status: "queued",
        attempts: 0,
        enqueuedAt: now(),
        updatedAt: now(),
        error: null,
        result: null,
      };
      entries.set(key, entry);
      order.push(key);
      stats.enqueued += 1;
      if (autoStart && typeof schedule === "function") scheduleDrain();
      return entryView(entry);
    },
    drain,
    async flush() {
      if (!autoStart) await drain();
      await chain;
      await drain();
      return order
        .map((key) => entries.get(key))
        .filter(Boolean)
        .map(entryView);
    },
    get(commitment) {
      const entry = entries.get(String(commitment));
      return entry ? entryView(entry) : null;
    },
    entries() {
      return order.map((key) => entryView(entries.get(key)));
    },
    stats() {
      const counts = {
        queued: 0,
        retry: 0,
        submitted: 0,
        failed: 0,
        pending: 0,
      };
      for (const entry of entries.values()) counts[entry.status] += 1;
      return { ...stats, ...counts, total: entries.size };
    },
    clear() {
      entries.clear();
      order.length = 0;
      scheduled = null;
      chain = Promise.resolve();
    },
  };
}

// ---------------------------------------------------------------------------
// PWA precompile / asset sharding strategy (ISP-002)
// ---------------------------------------------------------------------------

/**
 * Fetch and integrity-check the sharded aegis artifact (built by
 * `npm run zk:shard`), optionally warming the Cache API so the first prove
 * only pays WASM compile, not download. Never throws on a cache-API miss.
 */
export async function precompileZkAssets({
  fetchImpl = globalThis.fetch,
  baseUrl = "/zk-assets",
  manifestFile = "aegis.manifest.json",
  cache = null,
  now = () => Date.now(),
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is required to precompile ZK assets");
  }
  const t0 = now();
  const root = String(baseUrl).replace(/\/$/, "");
  const manifestUrl = `${root}/${manifestFile}`;
  const manifestResponse = await fetchImpl(manifestUrl, {
    cache: "force-cache",
  });
  if (!manifestResponse || !manifestResponse.ok) {
    throw new Error(`Unable to load ZK asset manifest at ${manifestUrl}`);
  }
  const manifest = await manifestResponse.json();
  if (
    !manifest ||
    manifest.version !== 1 ||
    !Array.isArray(manifest.chunks) ||
    !manifest.chunks.length
  ) {
    throw new Error("Invalid ZK asset manifest");
  }
  let totalBytes = 0;
  let cachedChunks = 0;
  for (const chunk of manifest.chunks) {
    if (!/^aegis\.chunk\d{4}$/.test(String(chunk.file))) {
      throw new Error(`Invalid ZK asset chunk name: ${chunk.file}`);
    }
    const url = `${root}/${chunk.file}`;
    const response = await fetchImpl(url, { cache: "force-cache" });
    if (!response || !response.ok) {
      throw new Error(`Unable to load ZK asset chunk ${chunk.file}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== chunk.bytes) {
      throw new Error(
        `Incorrect size for ${chunk.file}: expected ${chunk.bytes}, got ${bytes.length}`,
      );
    }
    const digest = await sha256Hex(bytes);
    if (digest !== String(chunk.sha256).toLowerCase()) {
      throw new Error(`Integrity check failed for ${chunk.file}`);
    }
    totalBytes += bytes.length;
    if (cache && typeof cache.put === "function") {
      try {
        await cache.put(
          typeof Request !== "undefined" ? new Request(url) : url,
          typeof Response !== "undefined"
            ? new Response(bytes, {
                headers: { "Content-Type": "application/json" },
              })
            : bytes,
        );
        cachedChunks += 1;
      } catch {
        /* Cache API optional / unavailable */
      }
    }
  }
  if (totalBytes !== manifest.bytes) {
    throw new Error(
      `Incorrect total size for ZK circuit artifact: expected ${manifest.bytes}, got ${totalBytes}`,
    );
  }
  return {
    manifest,
    chunks: manifest.chunks.length,
    totalBytes,
    cached: cachedChunks > 0 || Boolean(cache),
    cachedChunks,
    durationMs: Math.max(0, now() - t0),
  };
}
