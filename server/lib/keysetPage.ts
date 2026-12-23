/**
 * Generic keyset paginator for history lists (#1079).
 *
 * Every history list (ISP-065 §2) pages by an opaque cursor over a total
 * order, and every page must honour the replica-lag tier (#1026). Before this
 * helper each handler repeated the cursor decode, the limit clamp, the lag
 * headers, the stale (209) response and the next-cursor math. Now a handler
 * supplies only what is specific to it:
 *
 *   - a {@link CursorCodec} (how a row's key is encoded into a cursor),
 *   - a lag-tier resolver (defaults to `getHistoryConn`),
 *   - a row source (SQL and/or in-memory, already ordered by the codec's order),
 *   - an optional row mapper,
 *
 * and shapes the response itself, so v0 and v1 bodies stay byte-identical.
 *
 * Page boundary rule: the source is asked for `limit + 1` rows. A next cursor
 * is issued only when that extra row exists, so the last page never carries a
 * cursor that leads to an empty page. This is the same rule on every list.
 *
 * Lag tier: the resolver is called on every page, not only the first, so a
 * client walking a long cursor chain is switched to the primary reserve, or
 * told the data is stale, as soon as lag crosses the budget mid-walk.
 */
import type { Response } from 'express'
import { getHistoryConn, REPLICA_LAG_BUDGET_MS } from '../db/connection.ts'

// ── Cursor codec ─────────────────────────────────────────────────────────────

export interface CursorCodec<K, Row> {
  /** Opaque cursor for the key of `row`. */
  encode(row: Row): string
  /** Key for a cursor, or null when the cursor is malformed. */
  decode(cursor: string): K | null
  /** Total order over rows. Sort and cursor filter must agree, so both use this. */
  compare(a: Row, b: Row): number
  /** True when `row` sorts strictly after the cursor key. */
  isAfter(row: Row, key: K): boolean
}

/** Key of the (server_seq, id) total order used by every history list. */
export interface SeqIdKey {
  seq: number
  id: string
}

export interface SeqIdRow {
  server_seq?: number
  id?: string | number
}

/** Code-unit comparison: the same order as Postgres `COLLATE "C"` and JS `<`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function encodeSeqIdCursor(seq: number, id: string | number): string {
  return Buffer.from(`${seq}:${id}`).toString('base64url')
}

export function decodeSeqIdCursor(cursor: string): SeqIdKey | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const idx = raw.indexOf(':')
    if (idx !== -1) {
      const seq = parseInt(raw.slice(0, idx), 10)
      const id = raw.slice(idx + 1)
      if (Number.isFinite(seq)) return { seq, id }
    }
  } catch {
    // malformed
  }
  return null
}

export function compareSeqId(a: SeqIdRow, b: SeqIdRow): number {
  const seqDiff = (a.server_seq || 0) - (b.server_seq || 0)
  if (seqDiff !== 0) return seqDiff
  return compareText(String(a.id || ''), String(b.id || ''))
}

export function isAfterSeqId(row: SeqIdRow, key: SeqIdKey): boolean {
  const s = row.server_seq || 0
  const id = String(row.id || '')
  return s > key.seq || (s === key.seq && compareText(id, key.id) > 0)
}

/** The (server_seq, id) codec shared by every history list. */
export const seqIdCursorCodec: CursorCodec<SeqIdKey, SeqIdRow> = {
  encode: (row) => encodeSeqIdCursor(Number(row.server_seq || 0), row.id ?? ''),
  decode: decodeSeqIdCursor,
  compare: compareSeqId,
  isAfter: isAfterSeqId,
}

/** Orders `rows` by the codec and keeps those after `key`. For in-memory sources. */
export function sliceAfter<K, Row>(codec: CursorCodec<K, Row>, rows: Row[], key: K | null): Row[] {
  const sorted = [...rows].sort(codec.compare)
  return key === null ? sorted : sorted.filter((row) => codec.isAfter(row, key))
}

// ── Lag tier ─────────────────────────────────────────────────────────────────

export interface LagTierConnection {
  client: any
  isStale: boolean
  lagMs: number
  asOfLsn: string
  tier: string
  release(): void
}

export type LagTierResolver = (budgetMs: number) => Promise<LagTierConnection>

// ── Paginator ────────────────────────────────────────────────────────────────

export interface KeysetSourceArgs<K> {
  conn: LagTierConnection
  key: K | null
  /** Number of rows to return: the page size plus one look-ahead row. */
  take: number
}

export interface KeysetPageOptions<K, Row, Out> {
  res: Response
  /** Raw cursor value; undefined means the first page. */
  cursor: string | undefined
  /** Page size, already clamped by the route's query schema. */
  limit: number
  codec: CursorCodec<K, Row>
  /**
   * Returns up to `take` rows after `key`, in codec order. Sources are tried
   * in order; a source that returns null (unavailable, or empty when another
   * source should answer) hands over to the next one.
   */
  sources: Array<(args: KeysetSourceArgs<K>) => Promise<Row[] | null> | Row[] | null>
  mapRow?: (row: Row) => Out
  resolveLagTier?: LagTierResolver
  lagBudgetMs?: number
}

export type KeysetPageResult<Out> =
  | {
      ok: true
      items: Out[]
      hasMore: boolean
      nextCursor: string | null
      lagMs: number
      asOfLsn: string
      tier: string
    }
  /** The paginator already sent the response (400 malformed cursor, 209 stale). */
  | { ok: false }

export const MALFORMED_CURSOR = 'Malformed cursor'

/**
 * Every history response carries X-Next-Cursor. An empty value means there
 * is no next page, so clients can rely on the header always being present.
 */
function setNextCursorHeader(res: Response, nextCursor: string | null): void {
  res.setHeader('X-Next-Cursor', nextCursor ?? '')
}

function sendStale(res: Response, conn: LagTierConnection, budgetMs: number): void {
  res.setHeader('Retry-After', '5')
  res.status(209).json({
    stale: true,
    tier: conn.tier,
    lagMs: conn.lagMs,
    asOfLsn: conn.asOfLsn,
    error: `Replica replication lag exceeds ${budgetMs / 1000}s budget and primary reserve is unavailable`,
  })
}

export async function keysetPage<K, Row, Out = Row>(
  options: KeysetPageOptions<K, Row, Out>,
): Promise<KeysetPageResult<Out>> {
  const {
    res,
    cursor,
    limit,
    codec,
    sources,
    mapRow = (row: Row) => row as unknown as Out,
    resolveLagTier = getHistoryConn as unknown as LagTierResolver,
    lagBudgetMs = REPLICA_LAG_BUDGET_MS,
  } = options

  let key: K | null = null
  if (cursor !== undefined) {
    key = codec.decode(cursor)
    if (key === null) {
      res.status(400).json({
        success: false,
        error: MALFORMED_CURSOR,
        issues: [{ path: 'cursor', message: 'cursor is not a valid page cursor' }],
      })
      return { ok: false }
    }
  }

  const conn = await resolveLagTier(lagBudgetMs)
  try {
    res.setHeader('X-Replica-Lag-Ms', String(Math.round(conn.lagMs)))
    res.setHeader('X-As-Of-LSN', conn.asOfLsn)

    if (conn.isStale) {
      sendStale(res, conn, lagBudgetMs)
      return { ok: false }
    }

    const take = limit + 1
    let rows: Row[] = []
    for (const source of sources) {
      const got = await source({ conn, key, take })
      if (got) {
        rows = got
        break
      }
    }

    const page = rows.slice(0, limit)
    const hasMore = rows.length > limit
    const last = page[page.length - 1]
    const nextCursor = hasMore && last !== undefined ? codec.encode(last) : null
    setNextCursorHeader(res, nextCursor)

    return {
      ok: true,
      items: page.map(mapRow),
      hasMore,
      nextCursor,
      lagMs: conn.lagMs,
      asOfLsn: conn.asOfLsn,
      tier: conn.tier,
    }
  } finally {
    conn.release()
  }
}
