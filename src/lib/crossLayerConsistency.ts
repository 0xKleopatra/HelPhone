/**
 * Cross-layer consistency helpers for issues #693-#696.
 * Pure and testable without a live RPC or wallet session.
 */

/** #693: a wallet disconnect invalidates any pending DAO intent. */
export interface WalletSession {
  address: string;
  network: string;
}

export function daoIntentValid(
  intent: { network: string; address: string },
  session: WalletSession | null,
): boolean {
  return (
    session !== null &&
    session.address === intent.address &&
    session.network === intent.network
  );
}

/** #694: exporter, bindings and hand-written wrappers must agree on types. */
export interface ContractField {
  name: string;
  type: string;
}

export function findContractDrift(sources: Record<string, readonly ContractField[]>): string[] {
  const names = new Set(Object.values(sources).flat().map((f) => f.name));
  const drift: string[] = [];
  for (const name of names) {
    const types = new Set(
      Object.values(sources)
        .flat()
        .filter((f) => f.name === name)
        .map((f) => f.type),
    );
    if (types.size > 1) drift.push(name);
  }
  return drift.sort();
}

/** #695: on-chain history wins over optimistic localStorage entries. */
export function reconcileHistory(
  chainEvents: readonly { id: string; status: string }[],
  localEntries: readonly { id: string; status: string }[],
) {
  const confirmed = new Map(chainEvents.map((e) => [e.id, e]));
  return localEntries.map((entry) => confirmed.get(entry.id) ?? { ...entry, status: "unconfirmed" });
}

/** #696: large batches must be split before exceeding resource limits. */
export function splitBatch<T>(items: readonly T[], maxEntriesPerTx: number): T[][] {
  const batches: T[][] = [];
  const size = Math.max(1, maxEntriesPerTx);
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}
