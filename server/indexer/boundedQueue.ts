/**
 * Bounded ledger ingestion queue (ISP-023).
 * Fetched ledgers are never dropped; polling pauses when the queue is full
 * or when pool / streamer pressure exceeds configured thresholds.
 */

export interface QueuedLedger<T = unknown> {
  ledger: number;
  payload: T;
  enqueuedAt: number;
}

export class BoundedLedgerQueue<T = unknown> {
  private readonly items: QueuedLedger<T>[] = [];
  readonly maxQueue: number;

  constructor(maxQueue = Number(process.env.INDEXER_MAX_QUEUE) || 1000) {
    this.maxQueue = Math.max(1, maxQueue);
  }

  get depth(): number {
    return this.items.length;
  }

  get full(): boolean {
    return this.items.length >= this.maxQueue;
  }

  enqueue(ledger: number, payload: T): boolean {
    if (this.full) return false;
    if (this.items.some((item) => item.ledger === ledger)) return true;
    this.items.push({ ledger, payload, enqueuedAt: Date.now() });
    this.items.sort((a, b) => a.ledger - b.ledger);
    return true;
  }

  dequeue(): QueuedLedger<T> | undefined {
    return this.items.shift();
  }

  peek(): QueuedLedger<T> | undefined {
    return this.items[0];
  }
}

export function shouldPausePolling(opts: {
  queueDepth: number;
  maxQueue: number;
  poolUtilization: number;
  poolPressureThreshold?: number;
  streamerLagMs?: number | null;
  streamerLagBudgetMs?: number;
}): { paused: boolean; reason: string | null } {
  const threshold = opts.poolPressureThreshold ?? Number(process.env.POOL_PRESSURE_THRESHOLD || 0.8);
  if (opts.queueDepth >= opts.maxQueue) {
    return { paused: true, reason: "queue_full" };
  }
  if (opts.poolUtilization >= threshold) {
    return { paused: true, reason: "pool_pressure" };
  }
  const lagBudget = opts.streamerLagBudgetMs ?? 30_000;
  if (opts.streamerLagMs != null && opts.streamerLagMs > lagBudget) {
    return { paused: true, reason: "streamer_lag" };
  }
  return { paused: false, reason: null };
}

export function resumeJitterMs(baseMs = 250): number {
  return baseMs + Math.floor(Math.random() * baseMs);
}
