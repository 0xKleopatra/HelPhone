/**
 * Signed federation halt propagation & warrant canary verification (ADR-018, ADR-019, ADR-021, #1057).
 */

import crypto from "node:crypto";

export interface HaltEnvelope {
  version: "1.0";
  payloadType: "halt";
  nodeId: string;
  jurisdiction: string;
  issuedAt: string;
  signerKeyId: string;
  signature: string;
  exemptFromShedding: true;
  costControlBypassAllowed: false;
}

export interface WarrantCanary {
  jurisdiction: string;
  statement: string;
  issuedAt: string;
  expiresAt: string;
  signerKeyId: string;
  signature: string;
}

export function verifyCanarySignature(
  canary: WarrantCanary,
  trustedHmacSecrets: Record<string, string>,
  nowMs = Date.now(),
): { valid: boolean; reason?: string } {
  const secret = trustedHmacSecrets[canary.signerKeyId];
  if (!secret) return { valid: false, reason: "untrusted_signer" };
  const exp = Date.parse(canary.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return { valid: false, reason: "canary_expired" };

  const canonical = `${canary.jurisdiction}|${canary.statement}|${canary.issuedAt}|${canary.expiresAt}|${canary.signerKeyId}`;
  const expected = crypto.createHmac("sha256", secret).update(canonical).digest("hex");
  if (expected !== canary.signature) return { valid: false, reason: "tampered_canary" };
  return { valid: true };
}

export class FederationHaltRegistry {
  private haltedNodes = new Set<string>();

  applyHalt(envelope: HaltEnvelope): void {
    if (envelope.payloadType !== "halt") return;
    this.haltedNodes.add(envelope.nodeId);
  }

  canForwardTo(nodeId: string, _costEnvelopeOverride?: boolean): boolean {
    // Cost-control kill switches (ADR-021) cannot re-enable a halted node.
    return !this.haltedNodes.has(nodeId);
  }
}
