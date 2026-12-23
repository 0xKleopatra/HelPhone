/**
 * Bounded operational metrics for ISP-022 / ISP-023 health reporting.
 * Labels stay in a fixed enum; secrets and raw auth payloads are never stored.
 */

export interface OpsSnapshot {
  rpc: {
    healthy: boolean;
    failoverCount: number;
    activeUrl: string | null;
  };
  footprint: {
    hits: number;
    misses: number;
    hitRate: number;
    epoch: number;
  };
  renewer: {
    lagMs: number | null;
    lastRunAt: number | null;
    lockMode: "redis" | "single-instance" | "deferred";
    degraded: boolean;
  };
  restoreRequiredCount: number;
  txFailures: Record<string, number>;
  indexer: {
    queueDepth: number;
    maxQueue: number;
    pollingPaused: boolean;
    pauseReason: string | null;
    eventsPerSecond: number;
  };
  pool: {
    utilization: number;
    waiting: number;
    acquireWaitMs: number;
    maxConnections: number;
  };
  streamer: {
    lagMs: number | null;
    offset: string | null;
  };
  partitions: {
    missing: string[];
  };
  exporter: {
    inProgress: boolean;
    lastCursor: string | null;
    lastError: string | null;
  };
  maintenance: {
    enabled: boolean;
    inWindow: boolean;
  };
}

const state: OpsSnapshot = {
  rpc: { healthy: true, failoverCount: 0, activeUrl: null },
  footprint: { hits: 0, misses: 0, hitRate: 0, epoch: 0 },
  renewer: { lagMs: null, lastRunAt: null, lockMode: "deferred", degraded: false },
  restoreRequiredCount: 0,
  txFailures: {},
  indexer: { queueDepth: 0, maxQueue: 1000, pollingPaused: false, pauseReason: null, eventsPerSecond: 0 },
  pool: { utilization: 0, waiting: 0, acquireWaitMs: 0, maxConnections: 20 },
  streamer: { lagMs: null, offset: null },
  partitions: { missing: [] },
  exporter: { inProgress: false, lastCursor: null, lastError: null },
  maintenance: { enabled: false, inWindow: false },
};

export function getOpsSnapshot(): OpsSnapshot {
  return JSON.parse(JSON.stringify(state)) as OpsSnapshot;
}

export function patchOpsSnapshot(patch: Partial<OpsSnapshot> | ((current: OpsSnapshot) => void)): void {
  if (typeof patch === "function") {
    patch(state);
    return;
  }
  Object.assign(state, patch);
}

export function recordTxFailure(category: string): void {
  const key = category.slice(0, 32);
  state.txFailures[key] = (state.txFailures[key] ?? 0) + 1;
}

export function bumpFootprintEpoch(): number {
  state.footprint.epoch += 1;
  return state.footprint.epoch;
}

export function resetOpsSnapshot(): void {
  state.rpc = { healthy: true, failoverCount: 0, activeUrl: null };
  state.footprint = { hits: 0, misses: 0, hitRate: 0, epoch: 0 };
  state.renewer = { lagMs: null, lastRunAt: null, lockMode: "deferred", degraded: false };
  state.restoreRequiredCount = 0;
  state.txFailures = {};
  state.indexer = { queueDepth: 0, maxQueue: 1000, pollingPaused: false, pauseReason: null, eventsPerSecond: 0 };
  state.pool = { utilization: 0, waiting: 0, acquireWaitMs: 0, maxConnections: 20 };
  state.streamer = { lagMs: null, offset: null };
  state.partitions = { missing: [] };
  state.exporter = { inProgress: false, lastCursor: null, lastError: null };
  state.maintenance = { enabled: false, inWindow: false };
}
