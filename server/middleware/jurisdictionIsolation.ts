export interface JurisdictionPolicy {
  halted: boolean;
  reason?: string;
  canaryToken?: string;
}

export interface LogEntryInput {
  tenantId: string;
  ip?: string;
  method: string;
  path: string;
}

export interface SanitizedLogEntry {
  tenantId: string;
  ip: string | null;
  method: string;
  path: string;
}

export function sanitizeRequestLog(
  entry: LogEntryInput,
  policy: JurisdictionPolicy,
): SanitizedLogEntry {
  return {
    tenantId: entry.tenantId,
    ip: policy.halted ? null : (entry.ip ?? null),
    method: entry.method,
    path: entry.path,
  };
}

export function buildJurisdiction451Response(policy: JurisdictionPolicy) {
  return {
    status: 451,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
    body: {
      error: "Unavailable For Legal Reasons",
      reason: policy.reason ?? "Service is isolated in this jurisdiction.",
    },
  };
}

export function isWarrantCanaryValid(
  canaryToken: string | null | undefined,
  expectedToken: string,
): boolean {
  return Boolean(canaryToken && canaryToken === expectedToken);
}
