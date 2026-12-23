/**
 * Indexer Daemon
 *
 * Background service that polls Soroban RPC for contract events
 * and stores them in PostgreSQL for fast querying.
 */
import * as StellarSdk from '@stellar/stellar-sdk';
import { observeLink } from '../middleware/metrics.ts';
import { persistLedgerBatch, groupEventsByLedger } from './batchPersist.ts';
import { BoundedLedgerQueue, shouldPausePolling, resumeJitterMs } from './boundedQueue.ts';
import { parseMultiContractEvents } from './eventIdentity.ts';
import { patchOpsSnapshot } from '../opsMetrics.ts';
import { getStats } from '../db/connection.ts';
import { loadAuditOffset, streamerLagMs } from './auditStreamer.js';
import { evaluateReliabilityAlerts, sendOperationalAlert, shouldEmitReliabilityAlert } from '../lib/alertWebhook.ts';
import { getOpsSnapshot } from '../opsMetrics.ts';

export interface IndexerConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  contractIds?: string[];
  pollIntervalMs: number;
  dbPool: any; // PostgreSQL pool
  maxQueue?: number;
  poolPressureThreshold?: number;
}

export interface IndexedEvent {
  eventType: string;
  contractId: string;
  ledgerSeq: number;
  txHash: string;
  eventIndex: number;
  topics: any[];
  data: any;
}

/**
 * Parse XDR event topics into human-readable format.
 */
export function parseEventTopics(topics: any[]): string[] {
  return topics.map(topic => {
    if (typeof topic === 'string') return topic;
    if (topic?.toString) return topic.toString();
    return JSON.stringify(topic);
  });
}

/**
 * Decode event data from XDR.
 */
export function decodeEventData(data: any): any {
  if (!data) return null;
  if (typeof data === 'object' && data._switch) {
    // Soroban SCVal
    return data._value;
  }
  return data;
}

/**
 * Fetch events from Soroban RPC starting from a given ledger.
 */
export async function fetchEvents(
  server: StellarSdk.SorobanRpc.Server,
  contractId: string | string[],
  fromLedger: number,
  limit: number = 100
): Promise<any[]> {
  const contractIds = Array.isArray(contractId) ? contractId.filter(Boolean) : [contractId];
  try {
    const response = await server.getEvents({
      startLedger: fromLedger,
      filters: [{
        type: 'contract',
        contractIds,
      }],
      limit,
      sortOrder: 'asc',
    });

    return response.events || [];
  } catch (error) {
    console.error('Failed to fetch events:', error);
    return [];
  }
}

/**
 * Store an indexed event in the database.
 */
export async function storeEvent(
  dbPool: any,
  event: IndexedEvent
): Promise<void> {
  const query = `
    INSERT INTO event_index (event_type, contract_id, ledger_seq, tx_hash, event_index, topics, data)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT DO NOTHING
  `;

  await dbPool.query(query, [
    event.eventType,
    event.contractId,
    event.ledgerSeq,
    event.txHash,
    event.eventIndex,
    JSON.stringify(event.topics),
    JSON.stringify(event.data),
  ]);
}

/**
 * Get the last indexed ledger from the cursor table.
 */
export async function getLastIndexedLedger(dbPool: any): Promise<number> {
  const result = await dbPool.query(
    'SELECT last_ledger FROM indexer_cursor WHERE id = 1'
  );
  return result.rows[0]?.last_ledger || 0;
}

/**
 * Indexer lag (#795): ledger close → event visible in history, in seconds.
 * Budget is perf-budget.json `links.indexerLag.p95Seconds`; a breach fails the
 * perf:budget verdict. Returns null when the RPC omits the close time.
 */
export function indexerLagSeconds(ledgerClosedAt: string | undefined, now = Date.now()): number | null {
  const closed = ledgerClosedAt ? Date.parse(ledgerClosedAt) : NaN;
  return Number.isFinite(closed) ? Math.max(0, (now - closed) / 1000) : null;
}

/**
 * Update the indexer cursor to the latest processed ledger.
 */
export async function updateCursor(
  dbPool: any,
  ledger: number
): Promise<void> {
  await dbPool.query(
    'UPDATE indexer_cursor SET last_ledger = $1, updated_at = NOW() WHERE id = 1',
    [ledger]
  );
}

/**
 * Main indexer loop. Call this to start the daemon.
 */
export async function startIndexer(config: IndexerConfig): Promise<void> {
  const server = new StellarSdk.SorobanRpc.Server(config.rpcUrl);
  const { dbPool, contractId, pollIntervalMs } = config;
  const contractIds = config.contractIds?.length ? config.contractIds : [contractId];
  const queue = new BoundedLedgerQueue(config.maxQueue ?? (Number(process.env.INDEXER_MAX_QUEUE) || 1000));
  const poolPressureThreshold = config.poolPressureThreshold ?? (Number(process.env.POOL_PRESSURE_THRESHOLD) || 0.8);

  console.log(`[Indexer] Starting indexer daemon for contracts ${contractIds.join(',')}`);

  while (true) {
    try {
      const stats = typeof getStats === 'function' ? getStats() : { active: 0, maxConnections: 20, waiting: 0 };
      const utilization = stats.maxConnections ? stats.active / stats.maxConnections : 0;
      let streamerLag: number | null = null;
      try {
        const offset = await loadAuditOffset((sql: string, params?: unknown[]) => dbPool.query(sql, params));
        streamerLag = streamerLagMs(offset?.updated_at);
        patchOpsSnapshot((ops) => {
          ops.streamer.lagMs = streamerLag;
          ops.streamer.offset = offset?.last_ledger != null ? String(offset.last_ledger) : null;
        });
      } catch {
        streamerLag = null;
      }
      const pause = shouldPausePolling({
        queueDepth: queue.depth,
        maxQueue: queue.maxQueue,
        poolUtilization: utilization,
        poolPressureThreshold,
        streamerLagMs: streamerLag,
      });
      patchOpsSnapshot((ops) => {
        ops.indexer.queueDepth = queue.depth;
        ops.indexer.maxQueue = queue.maxQueue;
        ops.indexer.pollingPaused = pause.paused;
        ops.indexer.pauseReason = pause.reason;
        ops.pool.utilization = utilization;
        ops.pool.waiting = stats.waiting ?? 0;
        ops.pool.maxConnections = stats.maxConnections ?? 20;
      });

      if (!pause.paused) {
        const lastLedger = await getLastIndexedLedger(dbPool);
        const events = await fetchEvents(server, contractIds, lastLedger + 1);
        if (events.length > 0) {
          const identified = parseMultiContractEvents(events);
          const byLedger = new Map<number, typeof identified>();
          for (const event of identified) {
            const ledger = Number(event.ledgerSequence ?? event.ledgerSeq);
            const list = byLedger.get(ledger) ?? [];
            list.push(event);
            byLedger.set(ledger, list);
          }
          for (const [ledger, ledgerEvents] of [...byLedger.entries()].sort((a, b) => a[0] - b[0])) {
            if (!queue.enqueue(ledger, ledgerEvents)) break;
          }
        }
      }

      while (queue.depth > 0) {
        const next = queue.dequeue();
        if (!next) break;
        const ledgerEvents = next.payload as Array<Record<string, unknown>>;
        const persistable = ledgerEvents.map((event) => ({
          eventType: parseEventTopics((event.topics as unknown[]) ?? [])[0] || 'unknown',
          contractId: String(event.contractId ?? ''),
          ledgerSeq: Number(event.ledgerSequence ?? event.ledgerSeq),
          txHash: String(event.transactionHash ?? event.txHash ?? ''),
          eventIndex: Number(event.eventIndex),
          topics: parseEventTopics((event.topics as unknown[]) ?? []),
          data: decodeEventData(event.data),
        }));
        const grouped = groupEventsByLedger(persistable);
        for (const batch of grouped.values()) {
          await persistLedgerBatch(dbPool, batch);
        }
        await updateCursor(dbPool, next.ledger);
        const lastEvent = ledgerEvents[ledgerEvents.length - 1] as { ledgerClosedAt?: string };
        const lag = indexerLagSeconds(lastEvent?.ledgerClosedAt);
        if (lag !== null) observeLink('indexer.lag', lag);
      }

      const alerts = evaluateReliabilityAlerts(getOpsSnapshot());
      for (const alert of alerts) {
        if (!shouldEmitReliabilityAlert(alert.rule)) continue;
        void sendOperationalAlert(alert).catch((err) => {
          console.error('[Indexer] reliability alert delivery failed', err);
        });
      }
    } catch (error) {
      console.error('[Indexer] Error in indexer loop:', error);
    }

    const delay = pollIntervalMs + (queue.depth === 0 ? 0 : resumeJitterMs());
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}
