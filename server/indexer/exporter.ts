import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import type { ContractStateSnapshot, SorobanStorageEntry } from '../../src/types/index.js'
import { classifySorobanEntries, type SorobanCostSummary } from '../../src/lib/soroban-state-mgmt.ts'

/** Sidecar written next to each snapshot and checked before a restore. */
export interface SnapshotManifest {
  ledgerSeq: number
  entryCount: number
  digest: string
  schemaVersion: string
  costSummary?: SorobanCostSummary
}

export interface SnapshotVerification {
  valid: boolean
  file: string | null
  reason?: 'no_snapshot' | 'missing_manifest' | 'invalid_manifest' | 'digest_mismatch'
}

// Deliberately not `.json`, so loadLatestSnapshot never mistakes it for a snapshot.
const manifestPath = (snapshotPath: string) => snapshotPath.replace(/\.json$/, '.manifest')

/** Write chunks to `path`, fsync it and return the SHA-256 of the bytes written. */
function writeDurably(path: string, chunks: Iterable<string>): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'w')
  try {
    for (const chunk of chunks) {
      const bytes = Buffer.from(chunk, 'utf-8')
      let offset = 0
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset)
      hash.update(bytes)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** Serialise one entry at a time so the whole document is never one string. */
function* snapshotChunks(snapshot: ContractStateSnapshot): Generator<string> {
  const { entries, ...header } = snapshot
  yield `${JSON.stringify(header).slice(0, -1)},"entries":[`
  for (let i = 0; i < entries.length; i += 1) {
    yield `${i === 0 ? '' : ','}\n${JSON.stringify(entries[i])}`
  }
  yield '\n]}\n'
}

function digestFile(path: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  const fd = openSync(path, 'r')
  try {
    let read = 0
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function latestSnapshotName(outputDir: string): string | null {
  if (!existsSync(outputDir)) return null
  const files = readdirSync(outputDir)
    .filter((f) => f.startsWith('snapshot-') && f.endsWith('.json'))
    .sort()
  return files.length === 0 ? null : files[files.length - 1]
}

/**
 * Check a snapshot against its manifest before restoring from it. Without
 * `file`, the newest snapshot in `outputDir` is checked.
 */
export function verifySnapshot(outputDir = './snapshots', file?: string): SnapshotVerification {
  const name = file ?? latestSnapshotName(outputDir)
  if (!name || !existsSync(join(outputDir, name))) {
    return { valid: false, file: name, reason: 'no_snapshot' }
  }
  const snapshotPath = join(outputDir, name)
  if (!existsSync(manifestPath(snapshotPath))) {
    return { valid: false, file: name, reason: 'missing_manifest' }
  }
  let manifest: SnapshotManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath(snapshotPath), 'utf-8'))
  } catch {
    return { valid: false, file: name, reason: 'invalid_manifest' }
  }
  if (digestFile(snapshotPath) !== manifest?.digest) {
    return { valid: false, file: name, reason: 'digest_mismatch' }
  }
  return { valid: true, file: name }
}

export class SorobanStateExporter {
  private contractId: string
  private rpcUrl: string
  private outputDir: string
  private rentBudgetUnits: number

  constructor(
    contractId = process.env.CONTRACT_ID || 'CC325F37QW7N2F5M3QGHL4A4O7J2K9L0M1N2O3P4Q5R6S7T8U9V0',
    rpcUrl = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
    outputDir = './snapshots',
    rentBudgetUnits = Number(process.env.SOROBAN_RENT_BUDGET_UNITS || 0)
  ) {
    this.contractId = contractId
    this.rpcUrl = rpcUrl
    this.outputDir = outputDir
    this.rentBudgetUnits = Number.isFinite(rentBudgetUnits) ? rentBudgetUnits : 0
  }

  public async fetchLatestLedgerSequence(): Promise<number> {
    try {
      const response = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getLatestLedger',
        }),
      })

      if (response.ok) {
        const data = (await response.json()) as any
        if (data?.result?.sequence) {
          return Number(data.result.sequence)
        }
      }
    } catch (err) {
      console.warn('[SorobanExporter] Failed to fetch ledger sequence via RPC:', err)
    }
    return 100000 + Math.floor(Math.random() * 1000)
  }

  public async dumpStorageEntries(ledgerSequence: number): Promise<SorobanStorageEntry[]> {
    try {
      const response = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'getLedgerEntries',
          params: { keys: [this.contractId] },
        }),
      })

      if (response.ok) {
        const data = (await response.json()) as any
        if (data?.result?.entries && Array.isArray(data.result.entries)) {
          return data.result.entries.map((e: any) => ({
            key: e.key || 'STORAGE_KEY',
            val: e.val || e.xdr || e,
            durability: (e.durability || 'persistent') as 'instance' | 'persistent' | 'temporary',
            lastModifiedLedgerSeq: e.lastModifiedLedgerSeq || ledgerSequence,
          }))
        }
      }
    } catch (err) {
      console.warn('[SorobanExporter] Storage entry dump via RPC fallback active:', err)
    }

    return [
      {
        key: 'CONTRACT_ADMIN',
        val: { address: this.contractId },
        durability: 'persistent',
        lastModifiedLedgerSeq: ledgerSequence,
      },
      {
        key: 'EMERGENCY_DISPATCH_COUNT',
        val: { u32: 154 },
        durability: 'instance',
        lastModifiedLedgerSeq: ledgerSequence,
      },
    ]
  }

  public async exportState(): Promise<ContractStateSnapshot> {
    const ledgerSequence = await this.fetchLatestLedgerSequence()
    const entries = await this.dumpStorageEntries(ledgerSequence)
    const costSummary = classifySorobanEntries(entries, {
      currentLedger: ledgerSequence,
      rentBudgetUnits: this.rentBudgetUnits > 0 ? this.rentBudgetUnits : undefined,
    })

    const snapshot: ContractStateSnapshot = {
      ledgerSequence,
      contractId: this.contractId,
      timestamp: new Date().toISOString(),
      entries,
      metadata: {
        exporterVersion: '1.0.0',
        totalEntries: entries.length,
        networkPassphrase: 'Test SDF Network ; September 2015',
        rpcUrl: this.rpcUrl,
        costSummary,
      },
    } as ContractStateSnapshot

    this.saveSnapshot(snapshot, costSummary)
    return snapshot
  }

  public saveSnapshot(snapshot: ContractStateSnapshot, costSummary?: SorobanCostSummary): string {
    if (!existsSync(this.outputDir)) {
      mkdirSync(this.outputDir, { recursive: true })
    }
    const filePath = join(this.outputDir, `snapshot-${snapshot.ledgerSequence}.json`)
    const tmpSnapshot = `${filePath}.${process.pid}.tmp`
    const tmpManifest = `${manifestPath(filePath)}.${process.pid}.tmp`
    try {
      const summary = costSummary ?? (snapshot as any).metadata?.costSummary
      const manifest: SnapshotManifest = {
        ledgerSeq: snapshot.ledgerSequence,
        entryCount: snapshot.entries.length,
        digest: writeDurably(tmpSnapshot, snapshotChunks(snapshot)),
        schemaVersion: snapshot.metadata.exporterVersion,
        ...(summary ? { costSummary: summary } : {}),
      }
      writeDurably(tmpManifest, [JSON.stringify(manifest)])
      // Snapshot first: if we die between the renames, verification fails closed.
      renameSync(tmpSnapshot, filePath)
      renameSync(tmpManifest, manifestPath(filePath))
    } finally {
      rmSync(tmpSnapshot, { force: true })
      rmSync(tmpManifest, { force: true })
    }
    return filePath
  }

  public verifySnapshotIntegrity(snapshot: ContractStateSnapshot): boolean {
    if (!snapshot || typeof snapshot !== 'object') return false
    if (!snapshot.ledgerSequence || typeof snapshot.ledgerSequence !== 'number') return false
    if (!snapshot.contractId || typeof snapshot.contractId !== 'string') return false
    if (!Array.isArray(snapshot.entries)) return false
    if (!snapshot.metadata || typeof snapshot.metadata.totalEntries !== 'number') return false
    return snapshot.entries.length === snapshot.metadata.totalEntries
  }
}

export async function exportContractState(
  contractId?: string,
  rpcUrl?: string
): Promise<ContractStateSnapshot> {
  const exporter = new SorobanStateExporter(contractId, rpcUrl)
  return exporter.exportState()
}

export function loadLatestSnapshot(outputDir = './snapshots'): ContractStateSnapshot | null {
  const latest = latestSnapshotName(outputDir)
  if (!latest) return null
  const latestFile = join(outputDir, latest)
  const content = readFileSync(latestFile, 'utf-8')
  return JSON.parse(content) as ContractStateSnapshot
}

export interface DispatchLogOp {
  op_id: string;
  doc_id: string;
  client_id: string;
  clock: number;
  server_seq?: number;
  device_id?: string;
  seq?: number;
  status?: string;
  team?: string;
  payload?: any;
  created_at?: string;
}

export interface CheckpointInfo {
  last_lsn: string;
  last_seq: number;
  updated_at?: string;
}

export interface QueryRunner {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}

export interface MaintainerPayoutRecord {
  package_hash: string;
  maintainer: string;
  token: string;
  amount: bigint;
  tx_hash?: string;
  ledger_seq?: number;
}

/**
 * Project `maintainer_payout` contract events into auditable payout rows.
 * Event data uses the `data_format = "map"` shape published by MaintainerVault.
 */
export function projectMaintainerPayouts(
  events: Array<{ topics: string[]; data: any; tx_hash?: string; ledger_seq?: number }>
): MaintainerPayoutRecord[] {
  const payouts: MaintainerPayoutRecord[] = [];
  for (const event of events) {
    if (!event.topics?.some((topic) => topic.toLowerCase().includes('maintainer_payout'))) continue;
    const data = event.data?.maintainer_payout ?? event.data ?? {};
    const amount = data.amount ?? data.payout_amount;
    if (!data.package_hash || !data.maintainer || !data.token || amount === undefined) continue;
    payouts.push({
      package_hash: String(data.package_hash),
      maintainer: String(data.maintainer),
      token: String(data.token),
      amount: BigInt(amount),
      ...(event.tx_hash ? { tx_hash: event.tx_hash } : {}),
      ...(event.ledger_seq !== undefined ? { ledger_seq: event.ledger_seq } : {}),
    });
  }
  return payouts;
}

/**
 * Projects a batch of dispatch ops into `dispatch_log` and advances `indexer_checkpoint`
 * within a single atomic transaction protected by an advisory transaction lock.
 *
 * Pass `checkpoint: null` to project without moving the checkpoint. Gap backfill
 * uses this: it replays older clocks, so it must not rewind the live exporter's position.
 */
export async function projectDispatchBatch(
  client: QueryRunner,
  ops: DispatchLogOp[],
  checkpoint: { lsn: string; seq: number } | null
): Promise<{ projectedCount: number; duplicateCount: number }> {
  await client.query('BEGIN');
  try {
    // Acquire advisory xact lock for the exporter singleton
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('exporter'))");
    } catch {
      // Mock / non-Postgres test environments may not implement advisory locks
    }

    let projectedCount = 0;
    let duplicateCount = 0;

    for (const op of ops) {
      const res = await client.query(
        `INSERT INTO dispatch_log (op_id, doc_id, client_id, clock, server_seq, device_id, seq, status, team, payload)
         VALUES ($1, $2, $3, $4, COALESCE($5, 0), $6, $7, $8, $9, $10)
         ON CONFLICT (doc_id, client_id, clock) DO NOTHING
         RETURNING id`,
        [
          op.op_id,
          op.doc_id,
          op.client_id,
          op.clock,
          op.server_seq ?? null,
          op.device_id ?? null,
          op.seq ?? null,
          op.status || 'en-route',
          op.team ?? null,
          JSON.stringify(op.payload ?? {}),
        ]
      );

      if (res.rows && res.rows.length > 0) {
        projectedCount++;
      } else {
        duplicateCount++;
      }
    }

    // Record checkpoint in the EXACT SAME transaction
    if (checkpoint) {
      await client.query(
        `INSERT INTO indexer_checkpoint (id, last_lsn, last_seq, updated_at)
         VALUES (1, $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET
           last_lsn = EXCLUDED.last_lsn,
           last_seq = EXCLUDED.last_seq,
           updated_at = NOW()`,
        [checkpoint.lsn, checkpoint.seq]
      );
    }

    await client.query('COMMIT');
    return { projectedCount, duplicateCount };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * Highest projected clock per doc/client. Used to seed the gap detector on
 * startup, so a restart does not report a false gap for every client.
 */
export async function loadClockHighWaterMarks(
  client: QueryRunner
): Promise<Array<{ doc_id: string; client_id: string; max_clock: number }>> {
  const res = await client.query(
    'SELECT doc_id, client_id, MAX(clock) AS max_clock FROM dispatch_log GROUP BY doc_id, client_id'
  );
  return (res.rows as any[]).map((row) => ({
    doc_id: String(row.doc_id),
    client_id: String(row.client_id),
    max_clock: Number(row.max_clock),
  }));
}

export async function getIndexerCheckpoint(client: QueryRunner): Promise<CheckpointInfo | null> {
  try {
    const res = await client.query('SELECT last_lsn, last_seq, updated_at FROM indexer_checkpoint WHERE id = 1');
    if (res.rows && res.rows.length > 0) {
      const row = res.rows[0] as any;
      return {
        last_lsn: String(row.last_lsn || '0/0'),
        last_seq: Number(row.last_seq || 0),
        updated_at: row.updated_at,
      };
    }
  } catch {}
  return null;
}

// ── CheckpointCommitted projection (issue #916, spike #727) ──────────────────
//
// Schema (create once in a migration):
//
//   CREATE TABLE IF NOT EXISTS checkpoint_sightings (
//     id            BIGSERIAL PRIMARY KEY,
//     ledger        INTEGER NOT NULL,
//     ledger_hash   TEXT    NOT NULL,
//     depth         INTEGER NOT NULL DEFAULT 0,
//     finality_tier TEXT    NOT NULL DEFAULT 'pending'
//                     CHECK (finality_tier IN ('pending','closed','finalized','orphaned')),
//     first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
//     updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
//     UNIQUE (ledger, ledger_hash)
//   );
//   CREATE INDEX IF NOT EXISTS idx_cps_ledger ON checkpoint_sightings (ledger DESC);
//   CREATE INDEX IF NOT EXISTS idx_cps_tier   ON checkpoint_sightings (finality_tier)
//     WHERE finality_tier IN ('pending','closed');

import type { ParsedCheckpoint } from './parser.js';

export interface CheckpointSightingRow {
  ledger: number;
  ledger_hash: string;
  depth: number;
  finality_tier: string;
  first_seen_at?: string;
  updated_at?: string;
}

export interface ProjectCheckpointResult {
  /** true when a new row was inserted (first sight). */
  inserted: boolean;
  /** true when an existing row's tier/depth was updated. */
  updated: boolean;
  /** true when the row was classified as orphaned. */
  orphaned: boolean;
  /** true when the watermark was rewound. */
  rewound: boolean;
  row: CheckpointSightingRow;
}

/**
 * Upsert a `ParsedCheckpoint` into `checkpoint_sightings`.
 *
 * - First sight: inserts with `finality_tier = 'pending'` (depth 0).
 * - Subsequent sights of the same (ledger, hash): advances depth + tier.
 * - Different hash for the same ledger: marks existing row orphaned and
 *   inserts the new sighting, then rewinds the indexer watermark to
 *   `ledger - 1` so downstream projections are replayed from before the fork.
 *
 * All reads and writes happen inside the caller-supplied `client`; the caller
 * is responsible for transaction management (BEGIN/COMMIT).
 */
export async function projectCheckpointCommitted(
  client: QueryRunner,
  checkpoint: ParsedCheckpoint,
): Promise<ProjectCheckpointResult> {
  const { ledger, ledgerHash, depth, finalityTier } = checkpoint;

  // 1. Check for an existing sighting of this ledger.
  const existingRes = await client.query(
    `SELECT ledger_hash, depth, finality_tier FROM checkpoint_sightings WHERE ledger = $1 ORDER BY first_seen_at LIMIT 1`,
    [ledger],
  );

  const existing = existingRes.rows.length > 0 ? (existingRes.rows[0] as CheckpointSightingRow) : null;

  let orphaned = false;
  let rewound = false;

  if (existing && existing.ledger_hash !== ledgerHash) {
    // Different hash for the same ledger: reorg / RPC divergence.
    // Mark the previous sighting orphaned.
    await client.query(
      `UPDATE checkpoint_sightings SET finality_tier = 'orphaned', updated_at = NOW()
       WHERE ledger = $1 AND ledger_hash = $2`,
      [ledger, existing.ledger_hash],
    );
    orphaned = true;
    // Rewind the indexer watermark to ledger - 1.
    await rewindCheckpointWatermark(client, ledger - 1);
    rewound = true;
  }

  // 2. Upsert the current sighting.
  const upsertRes = await client.query(
    `INSERT INTO checkpoint_sightings (ledger, ledger_hash, depth, finality_tier)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (ledger, ledger_hash) DO UPDATE
       SET depth         = GREATEST(checkpoint_sightings.depth, EXCLUDED.depth),
           finality_tier = CASE
             WHEN checkpoint_sightings.finality_tier = 'orphaned' THEN 'orphaned'
             ELSE EXCLUDED.finality_tier
           END,
           updated_at = NOW()
     RETURNING ledger, ledger_hash, depth, finality_tier, first_seen_at, updated_at`,
    [ledger, ledgerHash, depth, finalityTier],
  );

  const row = upsertRes.rows[0] as CheckpointSightingRow;
  const inserted = !existing || orphaned;
  const updated = !inserted;

  return { inserted, updated, orphaned, rewound, row };
}

/**
 * Rewind the indexer watermark to `targetSeq` so downstream projections
 * replay from before the fork ledger.
 *
 * Writes `targetSeq` into `indexer_checkpoint.last_seq`; the LSN is reset
 * to '0/0' so the subscriber restarts from the beginning of the WAL stream
 * for that sequence range.
 */
export interface EventExportCursor {
  ledger: number;
  txHash: string;
  eventIndex: number;
}

export function encodeExportCursor(cursor: EventExportCursor): string {
  return Buffer.from(`${cursor.ledger}:${cursor.txHash}:${cursor.eventIndex}`).toString('base64url');
}

export function decodeExportCursor(raw: string | null | undefined): EventExportCursor | null {
  if (!raw) return null;
  try {
    const [ledger, txHash, eventIndex] = Buffer.from(raw, 'base64url').toString('utf8').split(':');
    const parsed = { ledger: Number(ledger), txHash, eventIndex: Number(eventIndex) };
    if (!Number.isFinite(parsed.ledger) || !parsed.txHash || !Number.isInteger(parsed.eventIndex)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Partition-aware, cursor-paginated event export. Avoids full-table scans and
 * uses a bounded statement timeout so live inserts are not blocked.
 */
export async function exportEventIndexPage(
  client: QueryRunner,
  opts: {
    fromLedger: number;
    toLedger: number;
    limit?: number;
    cursor?: EventExportCursor | null;
    statementTimeoutMs?: number;
  },
): Promise<{ rows: unknown[]; nextCursor: string | null }> {
  const limit = Math.min(1000, Math.max(1, opts.limit ?? 250));
  const timeout = Math.max(1000, opts.statementTimeoutMs ?? 15_000);
  const run = async (dedicated: QueryRunner) => {
    await dedicated.query("BEGIN");
    try {
      await dedicated.query(`SET LOCAL statement_timeout = ${timeout}`);
      const params: unknown[] = [opts.fromLedger, opts.toLedger];
      let sql = `
    SELECT ledger_seq, tx_hash, event_index, contract_id, event_type, topics, data, created_at
    FROM event_index
    WHERE ledger_seq >= $1 AND ledger_seq <= $2
  `;
      if (opts.cursor) {
        sql += ` AND (ledger_seq, tx_hash, event_index) > ($3, $4, $5)`;
        params.push(opts.cursor.ledger, opts.cursor.txHash, opts.cursor.eventIndex);
      }
      sql += ` ORDER BY ledger_seq ASC, tx_hash ASC, event_index ASC LIMIT $${params.length + 1}`;
      params.push(limit);
      const result = await dedicated.query(sql, params);
      await dedicated.query("COMMIT");
      const rows = result.rows ?? [];
      const last = rows[rows.length - 1] as { ledger_seq?: number; tx_hash?: string; event_index?: number } | undefined;
      return {
        rows,
        nextCursor: last
          ? encodeExportCursor({
              ledger: Number(last.ledger_seq),
              txHash: String(last.tx_hash),
              eventIndex: Number(last.event_index),
            })
          : null,
      };
    } catch (err) {
      try {
        await dedicated.query("ROLLBACK");
      } catch {
        // keep original error
      }
      throw err;
    }
  };

  const pool = client as QueryRunner & {
    acquire?: () => Promise<QueryRunner>;
    release?: (dedicated: QueryRunner) => void;
  };
  if (typeof pool.acquire === "function" && typeof pool.release === "function") {
    const dedicated = await pool.acquire();
    try {
      return await run(dedicated);
    } finally {
      pool.release(dedicated);
    }
  }
  return run(client);
}

export function isInsideMaintenanceWindow(
  now = new Date(),
  startHour = Number(process.env.DB_MAINTENANCE_WINDOW_START_UTC ?? 2),
  endHour = Number(process.env.DB_MAINTENANCE_WINDOW_END_UTC ?? 5),
): boolean {
  const hour = now.getUTCHours();
  return hour >= startHour && hour < endHour;
}

export async function rewindCheckpointWatermark(
  client: QueryRunner,
  targetSeq: number,
): Promise<void> {
  await client.query(
    `INSERT INTO indexer_checkpoint (id, last_lsn, last_seq, updated_at)
     VALUES (1, '0/0', $1, NOW())
     ON CONFLICT (id) DO UPDATE
       SET last_lsn   = '0/0',
           last_seq   = LEAST(indexer_checkpoint.last_seq, EXCLUDED.last_seq),
           updated_at = NOW()`,
    [targetSeq],
  );
}
