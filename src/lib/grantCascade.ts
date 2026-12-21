/**
 * ISP-021 grant cascade helper.
 *
 * Flow: helphone_dao.execute_grant_cascade
 *    → aegis_vault.release_dao_grant
 *    → emergency_vault.authorize_incident_payout
 *    → maintainer_vault.collect_fee / disburse
 *
 * A grant is never reported as disbursed until the chain confirms SUCCESS.
 */

import { requireCascadeContractIds } from "./env";
import { SorobanTxError } from "./sorobanTx";

export type CascadeHop = "helphone_dao" | "aegis_vault" | "emergency_vault" | "maintainer_vault";

export type CascadeStatus =
  | "proposed"
  | "executing"
  | "released"
  | "disbursed"
  | "fee-settled"
  | "failed"
  | "partial";

export interface CascadeError extends Error {
  hop: CascadeHop;
  category: string;
  proposalId: string | number;
}

export interface ExecuteGrantCascadeParams {
  proposalId: string | number | bigint;
  wallet: {
    signTransaction?: (xdr: string, opts: { networkPassphrase: string }) => Promise<unknown>;
    signAuthEntry?: (entryXdr: string, opts: { networkPassphrase: string }) => Promise<unknown>;
  };
  signer: string;
  incidentId: number;
  asset: string;
  recipient: string;
  amount: string | number | bigint;
  publicInputs?: Uint8Array | string;
  proofBytes?: Uint8Array | string;
}

const HOP_HINTS: Array<{ hop: CascadeHop; needles: string[] }> = [
  { hop: "helphone_dao", needles: ["helphone_dao", "cascadenotconfigured", "cascadealreadyexecuted", "daoerror"] },
  { hop: "aegis_vault", needles: ["aegis_vault", "unauthorizeddao", "release_dao_grant", "vaulterror"] },
  { hop: "emergency_vault", needles: ["emergency_vault", "authorize_incident_payout", "spikeerror", "alreadydisbursed"] },
  { hop: "maintainer_vault", needles: ["maintainer_vault", "collect_fee", "feesettlement"] },
];

export function identifyCascadeHop(error: unknown): CascadeHop {
  const text = String((error as { message?: string })?.message ?? error ?? "").toLowerCase();
  for (const entry of HOP_HINTS) {
    if (entry.needles.some((n) => text.includes(n))) return entry.hop;
  }
  return "helphone_dao";
}

export function cascadeError(proposalId: string | number, error: unknown): CascadeError {
  const hop = identifyCascadeHop(error);
  const err = new Error(
    `Grant cascade failed at ${hop} for proposal ${proposalId}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  ) as CascadeError;
  err.hop = hop;
  err.category =
    error instanceof SorobanTxError
      ? error.category
      : "authorization";
  err.proposalId = proposalId;
  return err;
}

export function reconcileCascadeStatus(events: Array<{ eventType?: string; topics?: string[]; type?: string }>): CascadeStatus {
  const names = events.map((e) =>
    String(e.eventType || e.type || e.topics?.[0] || "").toLowerCase(),
  );
  const has = (needle: string) => names.some((n) => n.includes(needle));
  if (has("maintainer") && (has("payout") || has("fee") || has("disburse"))) return "fee-settled";
  if (has("incident_payout") || has("incident-payout")) return "disbursed";
  if (has("dao_grant_released") || has("grant_released")) return "released";
  if (has("grant_cascade")) return "executing";
  return "proposed";
}

export async function executeGrantCascade(
  proposalId: string | number | bigint,
  params: Omit<ExecuteGrantCascadeParams, "proposalId">,
  deps: {
    sendDaoCall: (
      signer: string,
      functionName: string,
      args: unknown[],
      wallet: ExecuteGrantCascadeParams["wallet"],
    ) => Promise<{ hash: string; status?: string }>;
    encodeArgs: (params: ExecuteGrantCascadeParams) => unknown[];
    confirmIndexed?: (proposalId: string | number) => Promise<CascadeStatus>;
  },
): Promise<{
  hash: string;
  status: CascadeStatus;
  confirmed: boolean;
  contracts: ReturnType<typeof requireCascadeContractIds>;
}> {
  const contracts = requireCascadeContractIds();
  if (!params.wallet) {
    throw cascadeError(String(proposalId), new Error("Wallet is required to authorize the DAO hop"));
  }
  const full: ExecuteGrantCascadeParams = { proposalId, ...params };
  try {
    const result = await deps.sendDaoCall(
      params.signer,
      "execute_grant_cascade",
      deps.encodeArgs(full),
      params.wallet,
    );
    if (!result?.hash) {
      throw new Error("Cascade transaction submitted without a hash");
    }
    let status: CascadeStatus = "executing";
    if (deps.confirmIndexed) {
      status = await deps.confirmIndexed(String(proposalId));
    }
    const confirmed = status === "disbursed" || status === "fee-settled";
    return { hash: result.hash, status: confirmed ? status : "executing", confirmed, contracts };
  } catch (error) {
    throw cascadeError(String(proposalId), error);
  }
}
