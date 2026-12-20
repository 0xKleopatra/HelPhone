export interface StationKeyRecord {
  keyId: string;
  stationId: string;
  revoked: boolean;
  issuedAt: number;
}

export class StationKeyRegistry {
  private readonly keys = new Map<string, StationKeyRecord>();

  issue(keyId: string, stationId: string, issuedAt: number): void {
    this.keys.set(keyId, { keyId, stationId, revoked: false, issuedAt });
  }

  revoke(keyId: string): void {
    const rec = this.keys.get(keyId);
    if (rec) rec.revoked = true;
  }

  isTrusted(keyId: string): boolean {
    const rec = this.keys.get(keyId);
    return Boolean(rec && !rec.revoked);
  }
}

export class PersistentReplayCache {
  private readonly maxEntries: number;
  private sequences = new Map<string, number>();

  constructor(maxEntries = 1024, snapshotJson?: string) {
    this.maxEntries = maxEntries;
    if (snapshotJson) {
      const parsed = JSON.parse(snapshotJson) as Array<[string, number]>;
      for (const [k, v] of parsed) {
        this.sequences.set(k, v);
      }
    }
  }

  accept(sourceKey: string, seq: number): boolean {
    const prev = this.sequences.get(sourceKey);
    if (prev !== undefined && seq <= prev) {
      return false;
    }
    if (!this.sequences.has(sourceKey) && this.sequences.size >= this.maxEntries) {
      const oldest = this.sequences.keys().next().value;
      if (oldest !== undefined) this.sequences.delete(oldest);
    }
    this.sequences.set(sourceKey, seq);
    return true;
  }

  exportSnapshot(): string {
    return JSON.stringify(Array.from(this.sequences.entries()));
  }
}

export function mergePartitionedStates(
  local: Record<string, number>,
  hq: Record<string, number>,
): Record<string, number> {
  const merged: Record<string, number> = { ...local };
  for (const [k, v] of Object.entries(hq)) {
    merged[k] = Math.max(merged[k] ?? 0, v);
  }
  return merged;
}
