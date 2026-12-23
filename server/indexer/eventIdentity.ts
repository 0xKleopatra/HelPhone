/**
 * Stable Soroban event identity and multi-contract provenance (ISP-021 / ISP-023).
 *
 * Identity is (ledger, tx_hash, event_index). Contract ID is preserved as
 * provenance and is never inferred from event ordering.
 */

export interface EventIdentity {
  ledger: number;
  txHash: string;
  eventIndex: number;
  contractId: string;
}

export function eventIdentityKey(event: {
  ledger?: number;
  ledgerSeq?: number;
  ledgerSequence?: number;
  txHash?: string;
  transactionHash?: string;
  eventIndex?: number;
}): string {
  const ledger = Number(event.ledger ?? event.ledgerSeq ?? event.ledgerSequence);
  const txHash = String(event.txHash ?? event.transactionHash ?? "");
  const eventIndex = Number(event.eventIndex);
  if (!Number.isFinite(ledger) || !txHash || !Number.isInteger(eventIndex) || eventIndex < 0) {
    throw new Error("Event identity requires ledger, tx_hash, and event_index");
  }
  return `${ledger}:${txHash}:${eventIndex}`;
}

export function contractIdOf(event: { contractId?: string | { toString?: () => string }; contract_id?: string }): string {
  const raw = event.contractId ?? event.contract_id ?? "";
  return typeof raw === "string" ? raw : raw?.toString?.() ?? "";
}

export function dedupeEventsByIdentity<T extends Record<string, unknown>>(events: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const event of events) {
    const key = eventIdentityKey(event as never);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
  }
  return out;
}

const CASCADE_TOPICS = [
  "grant_cascade",
  "dao_grant_released",
  "incident_payout",
  "maintainer_fee",
  "maintainer_payout",
];

export function isCascadeEvent(topics: string[] | undefined): boolean {
  const topic = String(topics?.[0] ?? "").toLowerCase();
  return CASCADE_TOPICS.some((name) => topic.includes(name));
}

export function parseMultiContractEvents(
  rawEvents: Array<Record<string, unknown>>,
  knownContracts: Record<string, string> = {},
): Array<Record<string, unknown> & { identity: string; contractId: string; provenance: string }> {
  const reverse = new Map(Object.entries(knownContracts).map(([name, id]) => [id, name]));
  return dedupeEventsByIdentity(rawEvents).map((event) => {
    const contractId = contractIdOf(event as never);
    return {
      ...event,
      identity: eventIdentityKey(event as never),
      contractId,
      provenance: reverse.get(contractId) ?? "unknown",
    };
  });
}
