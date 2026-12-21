/**
 * Per-ledger batched event persistence (ISP-023).
 * One transaction per ledger, idempotent on (ledger_seq, tx_hash, event_index).
 */

export interface PersistableEvent {
  eventType: string;
  contractId: string;
  ledgerSeq: number;
  txHash: string;
  eventIndex: number;
  topics: unknown;
  data: unknown;
}

export interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }>;
  acquire?: () => Promise<Queryable>;
  release?: (client: Queryable) => void;
}

async function withDedicatedClient<T>(client: Queryable, fn: (dedicated: Queryable) => Promise<T>): Promise<T> {
  if (typeof client.acquire === "function" && typeof client.release === "function") {
    const dedicated = await client.acquire();
    try {
      return await fn(dedicated);
    } finally {
      client.release(dedicated);
    }
  }
  return fn(client);
}

const INSERT_SQL = `
INSERT INTO event_index (event_type, contract_id, ledger_seq, tx_hash, event_index, topics, data)
SELECT * FROM UNNEST(
  $1::varchar[],
  $2::varchar[],
  $3::bigint[],
  $4::varchar[],
  $5::int[],
  $6::jsonb[],
  $7::jsonb[]
)
ON CONFLICT (ledger_seq, tx_hash, event_index) DO NOTHING
`;

export async function persistLedgerBatch(
  client: Queryable,
  events: PersistableEvent[],
): Promise<{ attempted: number; insertedHint: number }> {
  if (events.length === 0) return { attempted: 0, insertedHint: 0 };

  const eventTypes: string[] = [];
  const contractIds: string[] = [];
  const ledgers: number[] = [];
  const hashes: string[] = [];
  const indexes: number[] = [];
  const topics: string[] = [];
  const data: string[] = [];

  for (const event of events) {
    eventTypes.push(event.eventType);
    contractIds.push(event.contractId);
    ledgers.push(event.ledgerSeq);
    hashes.push(event.txHash);
    indexes.push(event.eventIndex);
    topics.push(JSON.stringify(event.topics ?? []));
    data.push(JSON.stringify(event.data ?? null));
  }

  return withDedicatedClient(client, async (dedicated) => {
    await dedicated.query("BEGIN");
    try {
      const result = await dedicated.query(INSERT_SQL, [
        eventTypes,
        contractIds,
        ledgers,
        hashes,
        indexes,
        topics,
        data,
      ]);
      await dedicated.query("COMMIT");
      return { attempted: events.length, insertedHint: result.rowCount ?? events.length };
    } catch (err) {
      try {
        await dedicated.query("ROLLBACK");
      } catch {
        // keep original error
      }
      throw err;
    }
  });
}

export function groupEventsByLedger<T extends { ledgerSeq: number }>(events: T[]): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const event of events) {
    const list = groups.get(event.ledgerSeq) ?? [];
    list.push(event);
    groups.set(event.ledgerSeq, list);
  }
  return groups;
}
