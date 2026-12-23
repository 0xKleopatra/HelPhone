/**
 * Per-jurisdiction legal sign-off artefact and fail-closed gate (ADR-019, #1056).
 * Contains zero PII (no wallet address, IP, or request id).
 */

export interface JurisdictionSignoffArtefact {
  jurisdiction: string;
  policyId: string;
  policyHash: string;
  scope: string[];
  reviewer: string;
  signedAt: string;
  expiresAt: string;
  rollbackOwner: string;
  ipLoggingEnabled: boolean;
}

const PII_KEYS = new Set(["wallet", "walletAddress", "ip", "ipAddress", "requestId", "request_id"]);

export function isJurisdictionApproved(
  artefact: JurisdictionSignoffArtefact | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!artefact) return false;
  for (const key of Object.keys(artefact as unknown as Record<string, unknown>)) {
    if (PII_KEYS.has(key)) return false;
  }
  const expiresMs = Date.parse(artefact.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return false;
  return Boolean(artefact.jurisdiction && artefact.policyId && artefact.policyHash && artefact.reviewer);
}
