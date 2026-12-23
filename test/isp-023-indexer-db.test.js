import { describe, expect, it } from "vitest";
import { BoundedLedgerQueue, shouldPausePolling } from "../server/indexer/boundedQueue.ts";
import { persistLedgerBatch, groupEventsByLedger } from "../server/indexer/batchPersist.ts";
import { upcomingMonthWindows, requiredFuturePartitionNames } from "../server/db/partitioning.js";
import { decodeExportCursor, encodeExportCursor, isInsideMaintenanceWindow } from "../server/indexer/exporter.ts";
import { evaluateReliabilityAlerts } from "../server/lib/alertWebhook.ts";
import { persistAuditOffset, loadAuditOffset, streamerLagMs } from "../server/indexer/auditStreamer.js";

describe("ISP-023 indexer and database reliability", () => {
  it("bounds the ledger queue and never drops by truncation", () => {
    const queue = new BoundedLedgerQueue(2);
    expect(queue.enqueue(1, { a: 1 })).toBe(true);
    expect(queue.enqueue(2, { a: 2 })).toBe(true);
    expect(queue.enqueue(3, { a: 3 })).toBe(false);
    expect(queue.depth).toBe(2);
    expect(queue.dequeue().ledger).toBe(1);
  });

  it("pauses polling on queue, pool, or streamer pressure", () => {
    expect(shouldPausePolling({ queueDepth: 10, maxQueue: 10, poolUtilization: 0.1 }).paused).toBe(true);
    expect(shouldPausePolling({ queueDepth: 1, maxQueue: 10, poolUtilization: 0.95, poolPressureThreshold: 0.8 }).reason).toBe("pool_pressure");
    expect(shouldPausePolling({ queueDepth: 1, maxQueue: 10, poolUtilization: 0.1, streamerLagMs: 40_000 }).reason).toBe("streamer_lag");
  });

  it("batches one ledger into a single idempotent insert", async () => {
    const calls = [];
    const client = {
      async query(sql, params) {
        calls.push({ sql, params });
        return { rows: [], rowCount: 2 };
      },
    };
    const events = [
      { eventType: "grant_cascade", contractId: "C1", ledgerSeq: 4, txHash: "t", eventIndex: 0, topics: [], data: {} },
      { eventType: "incident_payout", contractId: "C2", ledgerSeq: 4, txHash: "t", eventIndex: 1, topics: [], data: {} },
    ];
    expect(groupEventsByLedger(events).get(4)).toHaveLength(2);
    await persistLedgerBatch(client, events);
    expect(calls.some((c) => /UNNEST/.test(c.sql))).toBe(true);
    expect(calls.filter((c) => /INSERT INTO event_index/.test(c.sql))).toHaveLength(1);
    expect(calls.map((c) => c.sql)).toEqual(expect.arrayContaining(["BEGIN", "COMMIT"]));
  });

  it("keeps BEGIN/INSERT/COMMIT on one dedicated pooled client", async () => {
    const dedicatedCalls = [];
    const dedicated = {
      async query(sql, params) {
        dedicatedCalls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    const pool = {
      released: false,
      async query() {
        throw new Error("pool.query must not run transactional statements");
      },
      async acquire() {
        return dedicated;
      },
      release() {
        this.released = true;
      },
    };
    await persistLedgerBatch(pool, [
      { eventType: "grant_cascade", contractId: "C1", ledgerSeq: 4, txHash: "t", eventIndex: 0, topics: [], data: {} },
    ]);
    expect(dedicatedCalls.map((c) => c.sql)[0]).toBe("BEGIN");
    expect(dedicatedCalls.some((c) => /UNNEST/.test(c.sql))).toBe(true);
    expect(pool.released).toBe(true);
  });

  it("prepares the next two monthly partition windows", () => {
    const windows = upcomingMonthWindows(new Date("2026-12-21T00:00:00Z"), 2);
    expect(windows.length).toBe(3);
    expect(requiredFuturePartitionNames("event_index", new Date("2026-12-21T00:00:00Z"))[0]).toMatch(/event_index_2026_12/);
  });

  it("round-trips exporter cursors and respects the maintenance window helper", () => {
    const encoded = encodeExportCursor({ ledger: 10, txHash: "abc", eventIndex: 2 });
    expect(decodeExportCursor(encoded)).toEqual({ ledger: 10, txHash: "abc", eventIndex: 2 });
    expect(typeof isInsideMaintenanceWindow(new Date("2026-12-21T03:00:00Z"), 2, 5)).toBe("boolean");
  });

  it("alerts on pool saturation, missing partitions, and streamer lag", () => {
    const alerts = evaluateReliabilityAlerts({
      pool: { utilization: 0.95 },
      partitions: { missing: ["event_index_2027_01"] },
      streamer: { lagMs: 31_000 },
      indexer: { queueDepth: 1000, maxQueue: 1000, pollingPaused: true },
      exporter: { lastError: "timeout" },
    });
    expect(alerts.map((a) => a.rule)).toEqual(expect.arrayContaining([
      "pool_saturation",
      "missing_future_partition",
      "streamer_lag",
      "ingestion_backlog",
      "export_failure",
    ]));
  });

  it("persists audit offsets for restart recovery", async () => {
    const store = new Map();
    const query = async (sql, params) => {
      if (/INSERT INTO audit_stream_offsets/.test(sql)) {
        store.set(params[0], { last_ledger: params[1], last_tx_hash: params[2], last_event_index: params[3], updated_at: new Date().toISOString() });
        return { rows: [] };
      }
      return { rows: store.has(params[0]) ? [store.get(params[0])] : [] };
    };
    await persistAuditOffset(query, { last_ledger: 12, last_tx_hash: "zz", last_event_index: 3 });
    const loaded = await loadAuditOffset(query);
    expect(loaded.last_ledger).toBe(12);
    expect(streamerLagMs(new Date(Date.now() - 5000).toISOString())).toBeGreaterThan(0);
  });
});
