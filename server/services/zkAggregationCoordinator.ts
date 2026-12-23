/**
 * Native bb aggregation coordinator (issue #866 / ADR-005 decision 3).
 *
 * Folds N responder_credential UltraHonk proofs into one constant-size proof
 * using the recursive_verifier circuit on the server, where memory budgets are
 * not capped by WASM32 (spike #605 showed N=5 OOMs in a browser; a server
 * process has no such ceiling).
 *
 * Trusted for liveness only — not soundness.  The aggregated proof is verified
 * on-chain; this coordinator cannot forge a valid proof.
 *
 * Memory and time budgets (from spike #605):
 *   N=1 outer proof: ~2.6 GB RSS, ~99 s on a 4-thread i5-4300U.
 *   N=5 outer proof: ~3× N=1 (extrapolation); server must have ≥10 GB RSS.
 *   Aggregated proof size: 14,592 bytes (456 fields × 32 bytes).
 *
 * Concurrency: one job runs at a time.  Additional requests queue; each slot
 * times out after AGGREGATE_TIMEOUT_MS.  The queue depth is bounded by
 * MAX_QUEUE_DEPTH; excess requests are rejected 503.
 */

import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { normalizeBase64 } from "../base64Utils.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Constants ─────────────────────────────────────────────────────────────────

/** N must match the compile-time global in circuits/recursive_verifier/src/main.nr */
export const AGGREGATE_N = 5;

/** Expected aggregated proof byte length (456 fields × 32 bytes). */
export const EXPECTED_PROOF_BYTES = 14_592;

/** Maximum memory the coordinator may use, in bytes (12 GB). */
export const MEMORY_BUDGET_BYTES = 12 * 1024 * 1024 * 1024;

/** Per-job wall-clock timeout in ms. */
const AGGREGATE_TIMEOUT_MS = Number(process.env.AGGREGATE_TIMEOUT_MS ?? 300_000);

/** Maximum concurrent jobs (always 1) + queued jobs. */
const MAX_QUEUE_DEPTH = Number(process.env.AGGREGATE_MAX_QUEUE ?? 4);

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AggregationRequest {
  /** N hex-encoded UltraHonk proofs. */
  proofs: string[];
  /** Inner verification key as array of field strings. */
  innerVk: string[];
  /** Inner VK hash (public input pinned in the circuit). */
  innerVkHash: string;
  /** Per-proof credential commitments (public). */
  credentialCommitments: string[];
  /** Per-proof nullifiers (public). */
  nullifiers: string[];
  /** Minimum credential level required (public). */
  minLevel: string;
  /** Epoch of the incident (public). */
  nowEpoch: string;
  /** Incident identifier (public). */
  incidentId: string;
}

export interface AggregationResult {
  /** Hex-encoded aggregated proof. */
  proof: string;
  /** Proof byte length — must equal EXPECTED_PROOF_BYTES. */
  proofBytes: number;
  /** Wall-clock ms taken. */
  elapsedMs: number;
  /** Peak RSS bytes at job completion. */
  peakRssBytes: number;
}

export class AggregationError extends Error {
  public readonly code: string
  public readonly httpStatus: number

  constructor(
    message: string,
    code: string,
    httpStatus: number = 400,
  ) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = "AggregationError";
  }
}

// ── Prover singleton (recursive_verifier circuit) ────────────────────────────

interface NoirInstance {
  execute(inputs: Record<string, unknown>): Promise<{ witness: unknown }>;
}

interface BackendInstance {
  instantiate(): Promise<void>;
  generateProof(witness: unknown): Promise<{ proof: Uint8Array }>;
  destroy?(): Promise<void>;
}

let _aggregatorNoir: NoirInstance | null = null;
let _aggregatorBackend: BackendInstance | null = null;
let _aggregatorReady = false;
let _aggregatorInitPromise: Promise<void> | null = null;

async function ensureAggregatorProver(): Promise<void> {
  if (_aggregatorReady) return;
  if (!_aggregatorInitPromise) {
    _aggregatorInitPromise = initAggregatorProver();
  }
  return _aggregatorInitPromise;
}

async function initAggregatorProver(): Promise<void> {
  const { Noir } = (await import("@noir-lang/noir_js")) as {
    Noir: new (circuit: unknown) => NoirInstance;
  };
  const { UltraHonkBackend } = (await import("@aztec/bb.js")) as unknown as {
    UltraHonkBackend: new (
      bytecode: string,
      opts: { threads: number },
    ) => BackendInstance;
  };
  const { cpus } = await import("os");

  const circuitPath = join(
    __dirname,
    "..",
    "..",
    "circuits",
    "recursive_verifier",
    "target",
    "recursive_verifier.json",
  );
  const circuit = JSON.parse(readFileSync(circuitPath, "utf-8")) as {
    bytecode: string;
  };
  circuit.bytecode = normalizeBase64(circuit.bytecode);

  _aggregatorNoir = new Noir(circuit);
  _aggregatorBackend = new UltraHonkBackend(circuit.bytecode, {
    threads: Math.max(1, cpus().length - 1),
  });

  console.log("[aggregator] Warming recursive_verifier CRS…");
  await _aggregatorBackend.instantiate();
  _aggregatorReady = true;
  console.log("[aggregator] Ready");
}

// ── Job queue ─────────────────────────────────────────────────────────────────

type JobResult = { resolve: (r: AggregationResult) => void; reject: (e: unknown) => void };
type QueueEntry = { req: AggregationRequest } & JobResult;

let _running = false;
const _queue: QueueEntry[] = [];

function drainQueue(): void {
  if (_running || _queue.length === 0) return;
  const entry = _queue.shift()!;
  _running = true;
  runJob(entry.req)
    .then(entry.resolve)
    .catch(entry.reject)
    .finally(() => {
      _running = false;
      drainQueue();
    });
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateRequest(req: AggregationRequest): void {
  if (!Array.isArray(req.proofs) || req.proofs.length !== AGGREGATE_N) {
    throw new AggregationError(
      `Exactly ${AGGREGATE_N} proofs required`,
      "INVALID_PROOF_COUNT",
    );
  }
  if (!Array.isArray(req.nullifiers) || req.nullifiers.length !== AGGREGATE_N) {
    throw new AggregationError(
      `Exactly ${AGGREGATE_N} nullifiers required`,
      "INVALID_NULLIFIER_COUNT",
    );
  }
  if (!Array.isArray(req.credentialCommitments) || req.credentialCommitments.length !== AGGREGATE_N) {
    throw new AggregationError(
      `Exactly ${AGGREGATE_N} credentialCommitments required`,
      "INVALID_COMMITMENT_COUNT",
    );
  }

  // Duplicate-nullifier rejection: no responder counted twice.
  const seen = new Set<string>();
  for (const n of req.nullifiers) {
    if (seen.has(n)) {
      throw new AggregationError(
        "Duplicate nullifier detected — each responder may appear only once",
        "DUPLICATE_NULLIFIER",
      );
    }
    seen.add(n);
  }

  for (let i = 0; i < req.proofs.length; i++) {
    const p = req.proofs[i];
    if (typeof p !== "string" || p.length === 0) {
      throw new AggregationError(
        `Proof at index ${i} is empty or not a string`,
        "INVALID_PROOF_FORMAT",
      );
    }
  }
}

// ── Core job ──────────────────────────────────────────────────────────────────

async function runJob(req: AggregationRequest): Promise<AggregationResult> {
  validateRequest(req);
  await ensureAggregatorProver();

  if (!_aggregatorNoir || !_aggregatorBackend) {
    throw new AggregationError(
      "Aggregator prover not ready",
      "PROVER_NOT_READY",
      503,
    );
  }

  // Convert hex proofs to field arrays.
  const proofFields: string[][] = req.proofs.map((hexProof, i) => {
    const buf = Buffer.from(hexProof, "hex");
    // UltraHonk proof: 456 fields × 32 bytes = 14,592 bytes.
    if (buf.length !== EXPECTED_PROOF_BYTES) {
      throw new AggregationError(
        `Inner proof at index ${i} is ${buf.length} bytes; expected ${EXPECTED_PROOF_BYTES}`,
        "INNER_PROOF_SIZE_MISMATCH",
      );
    }
    const fields: string[] = [];
    for (let offset = 0; offset < buf.length; offset += 32) {
      fields.push("0x" + buf.subarray(offset, offset + 32).toString("hex"));
    }
    return fields;
  });

  const inputs: Record<string, unknown> = {
    verification_key: req.innerVk,
    proofs: proofFields,
    inner_vk_hash: req.innerVkHash,
    credential_commitments: req.credentialCommitments,
    nullifiers: req.nullifiers,
    min_level: req.minLevel,
    now_epoch: req.nowEpoch,
    incident_id: req.incidentId,
  };

  const start = Date.now();
  const { witness } = await _aggregatorNoir.execute(inputs);
  const { proof } = await _aggregatorBackend.generateProof(witness);
  const elapsedMs = Date.now() - start;

  const peakRssBytes = process.memoryUsage().rss;

  if (peakRssBytes > MEMORY_BUDGET_BYTES) {
    console.warn(
      `[aggregator] RSS ${(peakRssBytes / 1e9).toFixed(1)} GB exceeds budget ${(MEMORY_BUDGET_BYTES / 1e9).toFixed(0)} GB`,
    );
  }

  if (proof.length !== EXPECTED_PROOF_BYTES) {
    throw new AggregationError(
      `Aggregated proof is ${proof.length} bytes; expected ${EXPECTED_PROOF_BYTES}`,
      "AGGREGATED_PROOF_SIZE_MISMATCH",
      500,
    );
  }

  console.log(
    `[aggregator] Done in ${(elapsedMs / 1000).toFixed(1)} s, RSS ${(peakRssBytes / 1e9).toFixed(1)} GB`,
  );

  return {
    proof: Buffer.from(proof).toString("hex"),
    proofBytes: proof.length,
    elapsedMs,
    peakRssBytes,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Enqueue an aggregation job.  Rejects immediately if the queue is full.
 * Times out after AGGREGATE_TIMEOUT_MS.
 */
export function enqueueAggregation(req: AggregationRequest): Promise<AggregationResult> {
  if (_queue.length >= MAX_QUEUE_DEPTH) {
    return Promise.reject(
      new AggregationError(
        "Aggregation queue full — coordinator is at capacity",
        "QUEUE_FULL",
        503,
      ),
    );
  }

  return new Promise<AggregationResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = _queue.findIndex((e) => e.resolve === resolve);
      if (idx !== -1) _queue.splice(idx, 1);
      reject(
        new AggregationError(
          `Aggregation job timed out after ${AGGREGATE_TIMEOUT_MS / 1000} s`,
          "TIMEOUT",
          504,
        ),
      );
    }, AGGREGATE_TIMEOUT_MS);

    _queue.push({
      req,
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });

    drainQueue();
  });
}

/** Returns coordinator health for the /aggregate/health endpoint. */
export function aggregatorHealth(): {
  ready: boolean;
  queueDepth: number;
  running: boolean;
} {
  return { ready: _aggregatorReady, queueDepth: _queue.length, running: _running };
}
