/**
 * History Routes
 *
 * REST API endpoints for querying indexed event history and merged
 * cross-border timelines across federated deployments (ISP-144).
 *
 * Paging (ISP-065 §2): every list endpoint pages with a keyset cursor over the
 * total order (server_seq, id). No endpoint uses LIMIT/OFFSET-style page
 * numbers, so a replica catching up between two requests cannot make rows be
 * skipped or repeated.
 */
import { Router, type Request, type Response } from 'express';
import type { ParsedEvent, CustodyMarker } from '../indexer/parser.ts';
import { getReplicationLagMs, getAsOfLsn } from '../db/connection.ts';
import {
  compareSeqId,
  decodeSeqIdCursor,
  encodeSeqIdCursor,
  isAfterSeqId,
  keysetPage,
  seqIdCursorCodec,
  sliceAfter,
  type CursorCodec,
  type KeysetSourceArgs,
  type SeqIdKey,
  type SeqIdRow,
} from '../lib/keysetPage.ts';
import { validate, validated } from '../middleware/validate.ts';
import { historyEventsQuerySchema, historyListQuerySchema, historyRequestParamsSchema } from '../schemas/index.ts';

const router = Router();

// In-memory event store fallback / cache for fast access and federated testing
const eventHistoryStore: (ParsedEvent & { id?: string | number; server_seq?: number; status?: string; created_at?: string })[] = [];
let globalHistorySeq = 0;

export function recordHistoryEvent(event: ParsedEvent & { id?: string | number; server_seq?: number; status?: string; created_at?: string }): void {
  if (!event.server_seq) {
    event.server_seq = ++globalHistorySeq;
  }
  if (!event.id) {
    event.id = event.requestId || `evt-${event.server_seq}`;
  }
  if (!event.status) {
    event.status = event.eventType === 'created' ? 'en-route' : event.eventType === 'resolved' ? 'delivered' : 'active';
  }
  if (!event.created_at) {
    event.created_at = event.timestamp ? new Date(event.timestamp).toISOString() : new Date().toISOString();
  }
  eventHistoryStore.push(event);
  if (eventHistoryStore.length > 5000) {
    eventHistoryStore.shift();
  }
}

export function getHistoryEvents(): ParsedEvent[] {
  return [...eventHistoryStore];
}

export function clearHistoryEvents(): void {
  eventHistoryStore.length = 0;
  globalHistorySeq = 0;
}

// Cursor math lives in server/lib/keysetPage.ts (#1079); these names are kept
// for existing importers.
export const encodeCursor = encodeSeqIdCursor;
export const decodeCursor = decodeSeqIdCursor;
/** Total order for keyset paging: (server_seq, id). */
export const compareHistoryKey = compareSeqId;
/** True when the row sorts strictly after the cursor position. */
export const isAfterCursor = isAfterSeqId;

type HistoryRow = (typeof eventHistoryStore)[number];
const historyCodec = seqIdCursorCodec as CursorCodec<SeqIdKey, HistoryRow>;

/** In-memory source: the fallback store, ordered and cut by the shared codec. */
function memorySource(rows: () => HistoryRow[]) {
  return ({ key, take }: KeysetSourceArgs<SeqIdKey>) => sliceAfter(historyCodec, rows(), key).slice(0, take);
}

// Attach lag and LSN headers to every history response
router.use(async (_req: Request, res: Response, next) => {
  try {
    const lagMs = await getReplicationLagMs();
    const asOfLsn = await getAsOfLsn();
    res.setHeader('X-Replica-Lag-Ms', String(Math.round(lagMs)));
    res.setHeader('X-As-Of-LSN', asOfLsn);
  } catch {}
  next();
});

/**
 * GET /api/history
 * Keyset cursor pagination over timeline / dispatch log.
 */
router.get('/', validate({ query: historyListQuerySchema }), async (req: Request, res: Response) => {
  const { cursor, limit } = validated<{ query: { cursor?: string; limit: number } }>(req).query;

  /** dispatch_log in Postgres; null (fall back to memory) when unavailable or empty. */
  const sqlSource = async ({ conn, key, take }: KeysetSourceArgs<SeqIdKey>) => {
    if (!conn.client || typeof conn.client.query !== 'function') return null;
    try {
      let querySql = 'SELECT * FROM dispatch_log ';
      const params: unknown[] = [];
      if (key) {
        querySql += 'WHERE (server_seq > $1 OR (server_seq = $1 AND id > $2)) ';
        params.push(key.seq, key.id);
      }
      querySql += `ORDER BY server_seq ASC, id ASC LIMIT $${params.length + 1}`;
      params.push(take);
      const result = await conn.client.query(querySql, params);
      return Array.isArray(result?.rows) && result.rows.length > 0 ? (result.rows as HistoryRow[]) : null;
    } catch {
      return null;
    }
  };

  const page = await keysetPage<SeqIdKey, HistoryRow>({
    res,
    cursor,
    limit,
    codec: historyCodec,
    sources: [sqlSource, memorySource(() => eventHistoryStore)],
  });
  if (!page.ok) return;
  return res.json(page.items);
});

/**
 * GET /api/history/events
 *
 * Query events with keyset cursor pagination, origin filtering, and custody
 * demarcation. Pages are ordered by (server_seq, id). The legacy `page` offset
 * parameter is no longer honoured; pass the `X-Next-Cursor` value as `cursor`.
 */
router.get('/events', validate({ query: historyEventsQuerySchema }), async (req: Request, res: Response) => {
  const query = validated<{
    query: {
      cursor?: string;
      limit: number;
      type?: string;
      origin_instance?: string;
      custody_marker?: string;
      include_foreign: string;
    };
  }>(req).query;

  try {
    let total = 0;
    const filtered = () => {
      let rows = [...eventHistoryStore];
      if (query.include_foreign === 'false') {
        rows = rows.filter((e) => !e.custodyMarker || e.custodyMarker === 'local_verified');
      }
      if (query.type) rows = rows.filter((e) => e.eventType === query.type);
      if (query.origin_instance) rows = rows.filter((e) => e.originInstance === query.origin_instance);
      if (query.custody_marker) rows = rows.filter((e) => e.custodyMarker === query.custody_marker);
      total = rows.length;
      return rows;
    };

    const page = await keysetPage<SeqIdKey, HistoryRow>({
      res,
      cursor: query.cursor,
      limit: query.limit,
      codec: historyCodec,
      sources: [memorySource(filtered)],
    });
    if (!page.ok) return;

    res.json({
      events: page.items,
      pagination: {
        limit: query.limit,
        total,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      },
      lagMs: page.lagMs,
      asOfLsn: page.asOfLsn,
    });
  } catch (error) {
    console.error('[History] Error querying events:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/history/events/:requestId
 *
 * Get all events for a specific emergency request across local and peer sources.
 */
router.get('/events/:requestId', validate({ params: historyRequestParamsSchema }), async (req: Request, res: Response) => {
  try {
    const { requestId } = req.params;
    const events = eventHistoryStore.filter((e) => e.requestId === requestId);
    events.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    res.json({
      requestId,
      events,
    });
  } catch (error) {
    console.error('[History] Error querying request events:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/history/timeline/:requestId
 *
 * Merged cross-border timeline with explicit provenance demarcation.
 * Flagged for tamper evidence and peer custody tracking.
 */
router.get('/timeline/:requestId', validate({ params: historyRequestParamsSchema }), async (req: Request, res: Response) => {
  try {
    const { requestId } = req.params;
    const events = eventHistoryStore.filter((e) => e.requestId === requestId);
    events.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    const timeline = events.map((ev) => {
      const isPeer = ev.custodyMarker === 'peer_asserted';
      const hasTamper = ev.federationVerified === false;
      return {
        timestamp: ev.timestamp,
        eventType: ev.eventType,
        actor: ev.responderAddress || ev.callerAddress,
        originInstance: ev.originInstance || 'local',
        custodyMarker: ev.custodyMarker || 'local_verified',
        provenanceLabel: isPeer
          ? `Asserted by peer instance (${ev.originInstance})`
          : 'Verified by local DAO',
        tamperDetected: hasTamper,
        verificationError: ev.federationError,
        details: ev.raw?.data || {},
      };
    });

    res.json({
      requestId,
      totalEvents: timeline.length,
      hasTamperAlert: timeline.some((t) => t.tamperDetected),
      timeline,
    });
  } catch (error) {
    console.error('[History] Error building timeline:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/history/stats
 *
 * Get aggregate statistics about indexed events including federation breakdown.
 */
router.get('/stats', async (req: Request, res: Response) => {
  try {
    const byType: Record<string, number> = {};
    const byCustody: Record<string, number> = {
      local_verified: 0,
      peer_asserted: 0,
      relayed: 0,
    };
    let tamperedCount = 0;

    for (const ev of eventHistoryStore) {
      byType[ev.eventType] = (byType[ev.eventType] || 0) + 1;
      const marker = ev.custodyMarker || 'local_verified';
      byCustody[marker] = (byCustody[marker] || 0) + 1;
      if (ev.federationVerified === false) {
        tamperedCount++;
      }
    }

    res.json({
      totalEvents: eventHistoryStore.length,
      byType,
      byCustody,
      tamperedCount,
      latestLedger: 0,
    });
  } catch (error) {
    console.error('[History] Error fetching stats:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function cascadeStatusFromEvents(events: Array<{ eventType?: string; topics?: string[]; type?: string }>) {
  const names = events.map((e) => String(e.eventType || e.type || e.topics?.[0] || '').toLowerCase());
  const has = (needle: string) => names.some((n) => n.includes(needle));
  if (has('maintainer') && (has('payout') || has('fee') || has('disburse'))) return 'fee-settled';
  if (has('incident_payout')) return 'disbursed';
  if (has('dao_grant_released')) return 'released';
  if (has('grant_cascade')) return 'executing';
  return 'proposed';
}

router.get('/cascade/:proposalId', async (req: Request, res: Response) => {
  const proposalId = String(req.params.proposalId || '');
  const conn = await getHistoryConn(REPLICA_LAG_BUDGET_MS);
  try {
    if (conn.isStale) return staleResponse(res, conn);
    let events: Array<Record<string, unknown>> = eventHistoryStore.filter((ev) =>
      JSON.stringify(ev).includes(proposalId),
    );
    if (conn.client && typeof conn.client.query === 'function') {
      const result = await conn.client.query(
        `SELECT ledger_seq, tx_hash, event_index, contract_id, event_type, topics, data
         FROM event_index
         WHERE data::text LIKE $1
         ORDER BY ledger_seq ASC, event_index ASC
         LIMIT 200`,
        [`%${proposalId}%`],
      );
      if (Array.isArray(result?.rows) && result.rows.length > 0) {
        events = parseMultiContractEvents(result.rows as Array<Record<string, unknown>>);
      }
    }
    const status = cascadeStatusFromEvents(events as Array<{ eventType?: string; topics?: string[] }>);
    res.json({ proposalId, status, events, confirmed: status === 'disbursed' || status === 'fee-settled' });
  } catch (error) {
    console.error('[History] cascade lookup failed:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    conn.client?.release?.();
  }
});

export default router;
