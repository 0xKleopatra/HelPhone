export interface TabLeaseCandidate {
  tabId: string;
  acquiredAtMs: number;
}

export function electStorageOwner(candidates: readonly TabLeaseCandidate[]): string | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort(
    (a, b) => a.acquiredAtMs - b.acquiredAtMs || a.tabId.localeCompare(b.tabId)
  );
  return sorted[0].tabId;
}

export class PriorityTransactionQueue {
  private readonly dispatchQueue: string[] = [];
  private readonly telemetryQueue: string[] = [];
  public droppedTelemetry = 0;

  constructor(private readonly maxTelemetryBatch = 64) {}

  enqueue(lane: 'dispatch' | 'telemetry', opId: string): void {
    if (lane === 'dispatch') {
      this.dispatchQueue.push(opId);
      return;
    }
    if (this.telemetryQueue.length >= this.maxTelemetryBatch) {
      this.droppedTelemetry += 1;
      return;
    }
    this.telemetryQueue.push(opId);
  }

  next(): string | undefined {
    return this.dispatchQueue.shift() ?? this.telemetryQueue.shift();
  }
}
