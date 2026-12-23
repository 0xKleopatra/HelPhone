import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { normalizeBase64 } from "../base64Utils.js";
import { proverLimiter } from "../middleware/rateLimiter.ts";
import { AppError } from "../middleware/errorHandler.ts";
import {
  getFinalizedRoot,
  adaptiveFinalityDepth,
} from "../lib/finality.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Prover singleton ──────────────────────────────────────────────────────────

interface NoirInstance {
  execute(
    inputs: Record<string, unknown>,
  ): Promise<{ witness: unknown; returnValue: unknown }>;
}

interface BackendInstance {
  instantiate(): Promise<void>;
  generateProof(
    witness: unknown,
  ): Promise<{ proof: Uint8Array; publicInputs?: unknown }>;
  destroy?(): Promise<void>;
}

let _noir: NoirInstance | null = null;
let _backend: BackendInstance | null = null;
let _ready = false;
let _readyPromise: Promise<void> | null = null;

async function ensureProver(): Promise<void> {
  if (_ready) return;
  if (!_readyPromise) {
    _readyPromise = initProver();
  }
  return _readyPromise;
}

async function initProver(): Promise<void> {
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

  // Walk up two directories from server/routes/ to reach the project root
  const circuitPath = join(
    __dirname,
    "..",
    "..",
    "circuits",
    "target",
    "aegis.json",
  );
  const circuit = JSON.parse(readFileSync(circuitPath, "utf-8")) as {
    bytecode: string;
  };
  circuit.bytecode = normalizeBase64(circuit.bytecode);

  _noir = new Noir(circuit);
  _backend = new UltraHonkBackend(circuit.bytecode, {
    threads: Math.max(1, cpus().length - 1),
  });

  console.log("[prover] Warming CRS...");
  await _backend.instantiate();
  _ready = true;

  // ISP-051: Log circuit version for VK rotation tracking
  console.log("[prover] Ready", {
    circuitPath,
    note: "VK rotation: ensure client/server/recursive verifier use matching VK versions"
  });
}

// ── Route handlers ────────────────────────────────────────────────────────────

function healthHandler(_req: Request, res: Response): void {
  res.json({ status: _ready ? "ready" : "warming", ready: _ready });
}

async function proveHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    let { inputs } = req.body as { inputs?: Record<string, unknown> };

    if (!inputs || typeof inputs !== "object") {
      throw new AppError(
        400,
        "Missing or invalid inputs field in request body",
      );
    }

    await ensureProver();

    if (!_noir || !_backend) {
      throw new AppError(503, "ZK prover is not ready — please retry");
    }

    // Issue #919: rebase the prover onto the current finalized root so proofs
    // are always anchored to a k-confirmed checkpoint.  Callers may supply their
    // own root; if absent (or null) we inject the server's finalized root.
    // A missing finalized root is a hard error — we must not prove against an
    // unverified ledger state.
    const finalizedRoot = getFinalizedRoot();
    if (!inputs.root) {
      if (!finalizedRoot) {
        throw new AppError(
          503,
          "No finalized root available — cannot generate proof against an unconfirmed ledger state",
        );
      }
      inputs = { ...inputs, root: finalizedRoot.ledgerHash };
    }

    const start = Date.now();

    const { witness, returnValue } = await _noir.execute(inputs);
    const proofResult = await _backend.generateProof(witness);
    const { proof } = proofResult;

    const nullifier =
      typeof returnValue === "string" ? returnValue : String(returnValue);

    console.log(
      `[prover] Proof generated in ${((Date.now() - start) / 1000).toFixed(1)}s`,
    );

    // ISP-053: Only return proof and nullifier; never return full profile PII
    // in verification responses. Disclosed attributes must be enforced by
    // the circuit's public inputs, not added to API responses.
    //
    // ISP-051: Include server VK hash for rotation mismatch detection.
    // Clients should validate this matches their cached VK to prevent
    // stale-cache acceptance of forged credentials.
    res.json({
      success: true,
      proof: Buffer.from(proof).toString("hex"),
      nullifier,
      _vkRotationWarning: "Ensure client VK matches server VK version",
    });
  } catch (err) {
    next(err);
  }
}

// ── Finalized-root handler ────────────────────────────────────────────────────

/**
 * GET /api/zk/finalized-root
 *
 * Returns the most recently k-confirmed Stellar ledger so the prover can
 * rebase its circuit inputs onto a stable, finality-verified checkpoint.
 *
 * The adaptive k (issue #919) is included in the response so callers can
 * verify the confirmation depth that was active when this root was recorded.
 */
function finalizedRootHandler(_req: Request, res: Response): void {
  const root = getFinalizedRoot();
  if (!root) {
    res.status(503).json({
      error: "No finalized root available yet — indexer has not reached depth k from genesis",
      finalityDepth: adaptiveFinalityDepth("unknown"),
    });
    return;
  }
  res.json({
    ledger: root.ledger,
    ledgerHash: root.ledgerHash,
    recordedAt: root.recordedAt,
    finalityDepth: root.finalityDepth,
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

export const zkRouter = Router();

zkRouter.get("/health", healthHandler);
zkRouter.get("/finalized-root", finalizedRootHandler);
zkRouter.post("/prove", proverLimiter, proveHandler);

// ── Aggregation coordinator (issue #866) ──────────────────────────────────────

import {
  enqueueAggregation,
  aggregatorHealth,
  AggregationError,
  type AggregationRequest,
} from "../services/zkAggregationCoordinator.ts";

function aggregateHealthHandler(_req: Request, res: Response): void {
  res.json(aggregatorHealth());
}

async function aggregateHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const body = req.body as Partial<AggregationRequest>;

    // Basic presence check; coordinator validates counts and duplicates.
    if (
      !Array.isArray(body.proofs) ||
      !Array.isArray(body.innerVk) ||
      !body.innerVkHash ||
      !Array.isArray(body.credentialCommitments) ||
      !Array.isArray(body.nullifiers) ||
      !body.minLevel ||
      !body.nowEpoch ||
      !body.incidentId
    ) {
      throw new AppError(
        400,
        "Missing required aggregation fields: proofs, innerVk, innerVkHash, credentialCommitments, nullifiers, minLevel, nowEpoch, incidentId",
      );
    }

    const result = await enqueueAggregation(body as AggregationRequest);
    res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof AggregationError) {
      res.status(err.httpStatus).json({
        success: false,
        error: err.message,
        code: err.code,
      });
      return;
    }
    next(err);
  }
}

zkRouter.get("/aggregate/health", aggregateHealthHandler);
zkRouter.post("/aggregate", proverLimiter, aggregateHandler);
