/**
 * Ledger-pinned Soroban simulate → restore → sign → submit flow (ISP-022).
 *
 * A transaction attempt selects one RPC endpoint, simulates against that
 * endpoint, records the simulation ledger, and submits through the same
 * endpoint. Health failover must not swap the RPC between those steps.
 * Stale simulations (more than MAX_LEDGER_STALENESS ledgers) are rebuilt.
 */

import {
  BASE_FEE,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

export const MAX_LEDGER_STALENESS = 2;
export const DEFAULT_FEE_MULTIPLIER = 1.15;
export const MAX_TX_ATTEMPTS = 4;
export const BASE_BACKOFF_MS = 250;

export type TxFailureCategory =
  | "rpc_degraded"
  | "footprint_expired"
  | "restore_required"
  | "authorization"
  | "permanent"
  | "stale_ledger"
  | "wallet_auth_entry";

export class SorobanTxError extends Error {
  readonly category: TxFailureCategory;
  readonly hop?: string;
  readonly rpcUrl: string;
  readonly retryable: boolean;
  readonly raw?: unknown;

  constructor(
    message: string,
    opts: {
      category: TxFailureCategory;
      rpcUrl: string;
      retryable: boolean;
      hop?: string;
      raw?: unknown;
    },
  ) {
    super(message);
    this.name = "SorobanTxError";
    this.category = opts.category;
    this.rpcUrl = opts.rpcUrl;
    this.retryable = opts.retryable;
    this.hop = opts.hop;
    this.raw = opts.raw;
  }
}

export interface PinnedRpcAttempt {
  rpcUrl: string;
  server: rpc.Server;
  simulationLedger: number | null;
}

export interface SimulateSubmitOptions {
  rpcUrl: string;
  networkPassphrase: string;
  wallet: {
    signTransaction?: (xdr: string, opts: { networkPassphrase: string }) => Promise<unknown>;
    signAuthEntry?: (entryXdr: string, opts: { networkPassphrase: string }) => Promise<unknown>;
  };
  sourceAddress: string;
  timeoutSecs?: number;
  maxLedgerStaleness?: number;
  feeMultiplier?: number;
  maxFeeStroops?: number;
  hop?: string;
  allowRestore?: boolean;
}

const metrics = {
  restoreRequired: 0,
  staleRejected: 0,
  failoverDuringAttempt: 0,
  failures: {} as Record<string, number>,
};

export function getSorobanTxMetrics() {
  return {
    restoreRequired: metrics.restoreRequired,
    staleRejected: metrics.staleRejected,
    failoverDuringAttempt: metrics.failoverDuringAttempt,
    failures: { ...metrics.failures },
  };
}

export function resetSorobanTxMetrics() {
  metrics.restoreRequired = 0;
  metrics.staleRejected = 0;
  metrics.failoverDuringAttempt = 0;
  metrics.failures = {};
}

function bumpFailure(category: string) {
  metrics.failures[category] = (metrics.failures[category] ?? 0) + 1;
}

export function pinRpcAttempt(rpcUrl: string, timeoutMs = 30_000): PinnedRpcAttempt {
  return {
    rpcUrl,
    server: new rpc.Server(rpcUrl, { timeout: timeoutMs }),
    simulationLedger: null,
  };
}

export function classifySorobanFailure(error: unknown): TxFailureCategory {
  const text = String(
    (error as { message?: string })?.message ?? error ?? "",
  ).toLowerCase();
  if (text.includes("restore") || text.includes("archived") || text.includes("needsrestore")) {
    return "restore_required";
  }
  if (
    text.includes("expiredentry") ||
    text.includes("invalidfootprint") ||
    text.includes("footprint")
  ) {
    return "footprint_expired";
  }
  if (text.includes("require_auth") || text.includes("unauthorized") || text.includes("auth")) {
    return "authorization";
  }
  if (
    text.includes("timeout") ||
    text.includes("503") ||
    text.includes("429") ||
    text.includes("econn") ||
    text.includes("network")
  ) {
    return "rpc_degraded";
  }
  return "permanent";
}

export function isRetryableCategory(category: TxFailureCategory): boolean {
  return category === "rpc_degraded" || category === "footprint_expired" || category === "stale_ledger";
}

export function jitteredBackoffMs(attempt: number, baseMs = BASE_BACKOFF_MS): number {
  const exp = Math.min(8_000, baseMs * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp / 2)));
  return exp + jitter;
}

export function estimateDynamicFee(opts: {
  minResourceFee?: string | number | null;
  inclusionFee?: string | number;
  multiplier?: number;
  maxFeeStroops?: number;
  restoreMinResourceFee?: string | number | null;
}): string {
  const inclusion = Number(opts.inclusionFee ?? BASE_FEE);
  const resource = Number(opts.minResourceFee ?? 0);
  const restore = Number(opts.restoreMinResourceFee ?? 0);
  if (![inclusion, resource, restore].every((n) => Number.isFinite(n) && n >= 0)) {
    throw new SorobanTxError("Invalid fee estimate from simulation", {
      category: "permanent",
      rpcUrl: "",
      retryable: false,
    });
  }
  const multiplier = opts.multiplier ?? DEFAULT_FEE_MULTIPLIER;
  const raw = Math.ceil((inclusion + resource + restore) * multiplier);
  const capped = opts.maxFeeStroops != null ? Math.min(raw, opts.maxFeeStroops) : raw;
  return String(Math.max(Number(BASE_FEE), capped));
}

function simulationLedgerOf(sim: unknown): number | null {
  const latest = (sim as { latestLedger?: number })?.latestLedger;
  return typeof latest === "number" && Number.isFinite(latest) ? latest : null;
}

function isRestoreSimulation(sim: unknown): boolean {
  const api = (rpc as unknown as { Api?: Record<string, (v: unknown) => boolean> }).Api;
  if (typeof api?.isSimulationRestore === "function") {
    try {
      return api.isSimulationRestore(sim);
    } catch {
      // fall through to structural detection
    }
  }
  return Boolean((sim as { restorePreamble?: unknown })?.restorePreamble);
}

function isSimulationError(sim: unknown): boolean {
  const api = (rpc as unknown as { Api?: Record<string, (v: unknown) => boolean> }).Api;
  if (typeof api?.isSimulationError === "function") {
    try {
      return api.isSimulationError(sim);
    } catch {
      // fall through
    }
  }
  return Boolean((sim as { error?: unknown })?.error);
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function signPrepared(
  preparedXdr: string,
  wallet: SimulateSubmitOptions["wallet"],
  networkPassphrase: string,
): Promise<string> {
  if (typeof wallet?.signTransaction !== "function") {
    throw new SorobanTxError("Wallet does not implement signTransaction()", {
      category: "authorization",
      rpcUrl: "",
      retryable: false,
    });
  }
  const signResult = await wallet.signTransaction(preparedXdr, { networkPassphrase });
  const signed =
    typeof signResult === "string"
      ? signResult
      : (signResult as { signedTxXdr?: string })?.signedTxXdr;
  if (!signed) {
    throw new SorobanTxError("Wallet returned an empty signed transaction", {
      category: "authorization",
      rpcUrl: "",
      retryable: false,
    });
  }
  return signed;
}

/**
 * Inspect simulation auth entries. Nested contract authorization is not
 * satisfied merely by signing the outer envelope. If an entry needs a
 * signature the wallet cannot produce, fail closed with a typed error.
 */
export async function ensureAuthEntriesSigned(
  sim: unknown,
  wallet: SimulateSubmitOptions["wallet"],
  sourceAddress: string,
  networkPassphrase: string,
  rpcUrl: string,
): Promise<void> {
  const auth = (sim as { result?: { auth?: unknown[] } })?.result?.auth;
  if (!Array.isArray(auth) || auth.length === 0) return;

  for (const entry of auth) {
    const credentials = (entry as { credentials?: { switch?: { name?: string }; address?: { address?: { toString?: () => string } } } })
      ?.credentials;
    const kind = credentials?.switch?.name ?? (entry as { credentials?: string })?.credentials;
    if (kind === "sorobanCredentialsSourceAccount" || kind === "sourceAccount") continue;
    const address =
      credentials?.address?.address?.toString?.() ??
      (entry as { address?: string })?.address ??
      "";
    if (address && address === sourceAddress) continue;
    if (typeof wallet.signAuthEntry === "function") {
      const xdr =
        typeof (entry as { toXDR?: (f?: string) => string }).toXDR === "function"
          ? (entry as { toXDR: (f?: string) => string }).toXDR("base64")
          : null;
      if (!xdr) {
        throw new SorobanTxError(
          "Authorization entry requires signing but could not be serialized",
          { category: "wallet_auth_entry", rpcUrl, retryable: false },
        );
      }
      await wallet.signAuthEntry(xdr, { networkPassphrase });
      continue;
    }
    throw new SorobanTxError(
      "Wallet cannot sign a required Soroban authorization entry; refusing to bypass require_auth",
      { category: "wallet_auth_entry", rpcUrl, retryable: false, raw: { address } },
    );
  }
}

async function restoreArchivedEntries(
  attempt: PinnedRpcAttempt,
  sim: { restorePreamble?: { minResourceFee?: string; transactionData?: unknown } },
  opts: SimulateSubmitOptions,
): Promise<void> {
  metrics.restoreRequired += 1;
  const preamble = sim.restorePreamble;
  if (!preamble) {
    throw new SorobanTxError("Simulation requires restore but restorePreamble is missing", {
      category: "restore_required",
      rpcUrl: attempt.rpcUrl,
      retryable: false,
      hop: opts.hop,
    });
  }
  const account = await attempt.server.getAccount(opts.sourceAddress);
  const fee = estimateDynamicFee({
    minResourceFee: preamble.minResourceFee,
    multiplier: opts.feeMultiplier,
    maxFeeStroops: opts.maxFeeStroops,
  });
  const builder = new TransactionBuilder(account, {
    fee,
    networkPassphrase: opts.networkPassphrase,
  }).addOperation(Operation.restoreFootprint({}));
  if (preamble.transactionData) {
    builder.setSorobanData(preamble.transactionData as never);
  }
  const restoreTx = builder.setTimeout(opts.timeoutSecs ?? 30).build();
  const restoreSim = await attempt.server.simulateTransaction(restoreTx);
  if (isSimulationError(restoreSim)) {
    throw new SorobanTxError(
      `Restore simulation failed: ${(restoreSim as { error?: string }).error}`,
      { category: "restore_required", rpcUrl: attempt.rpcUrl, retryable: true, hop: opts.hop, raw: restoreSim },
    );
  }
  const prepared = rpc.assembleTransaction(restoreTx, restoreSim as never).build();
  const signedXdr = await signPrepared(prepared.toXDR(), opts.wallet, opts.networkPassphrase);
  const sendResp = await attempt.server.sendTransaction(new Transaction(signedXdr, opts.networkPassphrase));
  if ((sendResp as { status?: string }).status === "ERROR") {
    throw new SorobanTxError("Restore transaction submission failed", {
      category: "restore_required",
      rpcUrl: attempt.rpcUrl,
      retryable: true,
      hop: opts.hop,
      raw: sendResp,
    });
  }
  const hash = (sendResp as { hash: string }).hash;
  for (let i = 0; i < 30; i++) {
    const result = await attempt.server.getTransaction(hash);
    if ((result as { status?: string }).status === "SUCCESS") return;
    if ((result as { status?: string }).status === "FAILED") {
      throw new SorobanTxError("Restore transaction failed on chain", {
        category: "restore_required",
        rpcUrl: attempt.rpcUrl,
        retryable: false,
        hop: opts.hop,
        raw: result,
      });
    }
    await sleep(1000);
  }
  throw new SorobanTxError("Restore transaction timed out", {
    category: "restore_required",
    rpcUrl: attempt.rpcUrl,
    retryable: true,
    hop: opts.hop,
  });
}

export async function simulateAssembleSignSubmit(
  rawTx: Transaction,
  opts: SimulateSubmitOptions,
): Promise<{ hash: string; result: unknown; simulationLedger: number | null; rpcUrl: string }> {
  const maxStaleness = opts.maxLedgerStaleness ?? MAX_LEDGER_STALENESS;
  let lastError: unknown;

  for (let attemptNo = 0; attemptNo < MAX_TX_ATTEMPTS; attemptNo++) {
    const attempt = pinRpcAttempt(opts.rpcUrl);
    try {
      let workingTx = rawTx;
      let sim = await attempt.server.simulateTransaction(workingTx);

      if (isRestoreSimulation(sim) && opts.allowRestore !== false) {
        await restoreArchivedEntries(attempt, sim as never, opts);
        const account = await attempt.server.getAccount(opts.sourceAddress);
        workingTx = TransactionBuilder.cloneFrom(workingTx, {
          fee: workingTx.fee,
          networkPassphrase: opts.networkPassphrase,
        })
          .setTimeout(opts.timeoutSecs ?? 30)
          .build();
        void account;
        sim = await attempt.server.simulateTransaction(workingTx);
      }

      if (isSimulationError(sim)) {
        const category = classifySorobanFailure((sim as { error?: string }).error);
        bumpFailure(category);
        throw new SorobanTxError(
          `Simulation failed${opts.hop ? ` at ${opts.hop}` : ""}: ${(sim as { error?: string }).error}`,
          { category, rpcUrl: attempt.rpcUrl, retryable: isRetryableCategory(category), hop: opts.hop, raw: sim },
        );
      }

      attempt.simulationLedger = simulationLedgerOf(sim);
      await ensureAuthEntriesSigned(sim, opts.wallet, opts.sourceAddress, opts.networkPassphrase, attempt.rpcUrl);

      const minResourceFee = (sim as { minResourceFee?: string }).minResourceFee;
      const fee = estimateDynamicFee({
        minResourceFee,
        inclusionFee: workingTx.fee,
        multiplier: opts.feeMultiplier,
        maxFeeStroops: opts.maxFeeStroops,
      });
      const assembled = rpc.assembleTransaction(workingTx, sim as never).build();
      const feeBumped =
        fee !== assembled.fee
          ? TransactionBuilder.cloneFrom(assembled, {
              fee,
              networkPassphrase: opts.networkPassphrase,
            }).build()
          : assembled;

      const signedXdr = await signPrepared(feeBumped.toXDR(), opts.wallet, opts.networkPassphrase);
      const latest = await attempt.server.getLatestLedger();
      if (
        attempt.simulationLedger != null &&
        latest.sequence - attempt.simulationLedger > maxStaleness
      ) {
        metrics.staleRejected += 1;
        bumpFailure("stale_ledger");
        throw new SorobanTxError(
          `Simulation ledger ${attempt.simulationLedger} is stale versus ${latest.sequence} (max ${maxStaleness})`,
          { category: "stale_ledger", rpcUrl: attempt.rpcUrl, retryable: true, hop: opts.hop },
        );
      }

      const sendResp = await attempt.server.sendTransaction(
        new Transaction(signedXdr, opts.networkPassphrase),
      );
      if ((sendResp as { status?: string }).status === "ERROR") {
        throw new SorobanTxError("Transaction submission error", {
          category: classifySorobanFailure(sendResp),
          rpcUrl: attempt.rpcUrl,
          retryable: true,
          hop: opts.hop,
          raw: sendResp,
        });
      }
      const hash = (sendResp as { hash: string }).hash;
      for (let i = 0; i < 30; i++) {
        const txResult = await attempt.server.getTransaction(hash);
        if ((txResult as { status?: string }).status === "SUCCESS") {
          return {
            hash,
            result: txResult,
            simulationLedger: attempt.simulationLedger,
            rpcUrl: attempt.rpcUrl,
          };
        }
        if ((txResult as { status?: string }).status === "FAILED") {
          const category = classifySorobanFailure(txResult);
          bumpFailure(category);
          throw new SorobanTxError(
            `Transaction failed${opts.hop ? ` at ${opts.hop}` : ""}`,
            { category, rpcUrl: attempt.rpcUrl, retryable: false, hop: opts.hop, raw: txResult },
          );
        }
        await sleep(1000);
      }
      throw new SorobanTxError("Transaction timed out", {
        category: "rpc_degraded",
        rpcUrl: attempt.rpcUrl,
        retryable: true,
        hop: opts.hop,
      });
    } catch (err) {
      lastError = err;
      const category =
        err instanceof SorobanTxError ? err.category : classifySorobanFailure(err);
      const retryable =
        err instanceof SorobanTxError ? err.retryable : isRetryableCategory(category);
      if (!retryable || attemptNo === MAX_TX_ATTEMPTS - 1) {
        if (err instanceof SorobanTxError) throw err;
        throw new SorobanTxError(err instanceof Error ? err.message : String(err), {
          category,
          rpcUrl: opts.rpcUrl,
          retryable: false,
          hop: opts.hop,
          raw: err,
        });
      }
      await sleep(jitteredBackoffMs(attemptNo));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
