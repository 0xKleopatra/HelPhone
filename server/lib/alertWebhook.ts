export type AlertSeverity = 'warning' | 'page'

export interface OperationalAlert {
  rule: string
  severity: AlertSeverity
  summary: string
  dashboardUrl: string
  runbookUrl: string
}

export function evaluateReliabilityAlerts(snapshot: {
  pool?: { utilization?: number };
  partitions?: { missing?: string[] };
  streamer?: { lagMs?: number | null };
  indexer?: { queueDepth?: number; maxQueue?: number; pollingPaused?: boolean };
  exporter?: { lastError?: string | null };
}): OperationalAlert[] {
  const alerts: OperationalAlert[] = [];
  if ((snapshot.pool?.utilization ?? 0) >= 0.9) {
    alerts.push({
      rule: 'pool_saturation',
      severity: 'page',
      summary: 'Database pool utilization is at or above 90%',
      dashboardUrl: '/health/ops',
      runbookUrl: 'docs/database-architecture.md',
    });
  }
  if ((snapshot.partitions?.missing?.length ?? 0) > 0) {
    alerts.push({
      rule: 'missing_future_partition',
      severity: 'page',
      summary: 'A required future partition is missing',
      dashboardUrl: '/health/ops',
      runbookUrl: 'docs/database-architecture.md',
    });
  }
  if ((snapshot.streamer?.lagMs ?? 0) > 30_000) {
    alerts.push({
      rule: 'streamer_lag',
      severity: 'warning',
      summary: 'Audit streamer lag exceeded 30 seconds',
      dashboardUrl: '/health/ops',
      runbookUrl: 'docs/telemetry-architecture.md',
    });
  }
  if (snapshot.indexer?.pollingPaused && (snapshot.indexer.queueDepth ?? 0) >= (snapshot.indexer.maxQueue ?? 1)) {
    alerts.push({
      rule: 'ingestion_backlog',
      severity: 'warning',
      summary: 'Indexer polling is paused because the ledger queue is full',
      dashboardUrl: '/health/ops',
      runbookUrl: 'docs/database-architecture.md',
    });
  }
  if (snapshot.exporter?.lastError) {
    alerts.push({
      rule: 'export_failure',
      severity: 'warning',
      summary: 'Event exporter reported a failure',
      dashboardUrl: '/health/ops',
      runbookUrl: 'docs/disaster-recovery.md',
    });
  }
  return alerts;
}

const lastAlertAt = new Map<string, number>();

export function shouldEmitReliabilityAlert(rule: string, now = Date.now(), cooldownMs = 5 * 60_000): boolean {
  const previous = lastAlertAt.get(rule) ?? 0;
  if (now - previous < cooldownMs) return false;
  lastAlertAt.set(rule, now);
  return true;
}

/** Deliver a deliberately metadata-only operational alert. */
export async function sendOperationalAlert(
  alert: OperationalAlert,
  options: { webhookUrl?: string; fetch?: typeof fetch } = {},
): Promise<boolean> {
  const webhookUrl = options.webhookUrl ?? process.env.ALERT_WEBHOOK_URL
  if (!webhookUrl) return false
  const response = await (options.fetch ?? fetch)(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(alert),
  })
  if (!response.ok) throw new Error(`alert webhook returned ${response.status}`)
  return true
}
