import { extractTrace, hopAttributes, hopContext, parseTraceparent } from "../lib/traceContext.js";
import { attributionFor } from "./auditAttribution.js";

// ── Exactly-once finalized audit rows (#1072) ─────────────────────────────
//
// A finalized audit row is keyed by (ledgerHash, checkpointSeq, eventId) so
// that replaying from a checkpoint is idempotent — the same triple is simply
// rejected by the sink's deduplication set.
//
// When a reorg orphans a checkpoint, one compensating row is emitted that
// references the original row's id. The original is never deleted (append-only
// ledger). Aid release is gated on `finalized` tier only; `pending` and
// `closed` are blocked.

/**
 * Compose the idempotency key for a finalized audit row.
 * The same (ledgerHash, checkpointSeq, eventId) triple always produces the
 * same string, so replay never inserts a duplicate.
 */
export function checkpointKey({ ledgerHash, checkpointSeq, eventId }) {
  if (!ledgerHash || checkpointSeq == null || !eventId)
    throw new Error("checkpointKey requires ledgerHash, checkpointSeq, and eventId");
  return `finalized:${ledgerHash}:${checkpointSeq}:${eventId}`;
}

/**
 * Build a compensating row for an orphaned checkpoint.
 * References the original row id; never deletes or mutates the original.
 *
 * @param {string} originalRowId  - id of the now-orphaned finalized row
 * @param {{ ledger: number, ledgerHash: string, checkpointSeq: number }} ctx
 * @returns {object} normalized audit row with type "checkpoint.orphaned"
 */
export function buildOrphanedCompensator(originalRowId, ctx) {
  const observedAt = new Date().toISOString();
  return normalizeContractEvent(
    {
      id: `orphaned:${ctx.ledgerHash}:${ctx.checkpointSeq}:${originalRowId}`,
      ledger: ctx.ledger ?? null,
      type: "checkpoint.orphaned",
      topic: "checkpoint.orphaned",
      payload: { originalRowId, ...ctx },
    },
    { source: "indexer", observedAt },
  );
}

/**
 * Returns true when the given finality tier permits aid release.
 * Only `finalized` rows pass; `pending` and `closed` are blocked.
 */
export function canReleaseAid(tier) {
  return tier === "finalized";
}

// Raw identifiers that must not survive into an attributed audit row (#926).
const IDENTITY_KEYS = ["actor", "signer", "userId", "user", "sub", "deviceId", "device_id"];

export function normalizeContractEvent(
  event,
  { source = "soroban", observedAt = new Date().toISOString(), attributionSecret = null } = {},
) {
  const id = event.id || event.pagingToken || `${event.ledger || "unknown"}:${event.txHash || event.transactionHash || "unknown"}:${event.topic || "event"}`;
  const traceparent = traceparentOf(event);
  // The indexer is a fan-out receiver: it keeps the submit/publish span as a
  // link and gives the audit row its own child span id. Without a carrier
  // neither is created, so an untraced ledger poll never starts a trace.
  const hop = hopContext(traceparent, event.trace?.links);
  // With an attribution secret, raw user identity is replaced by a daily hash.
  // Without one, the legacy `actor` field is kept as before.
  const attributed = attributionSecret !== null && attributionSecret !== undefined;
  const rawPayload = event.payload || event.value || event;
  return {
    id,
    source,
    observedAt,
    ledger: event.ledger || event.ledgerClosedAt || null,
    contractId: event.contractId || event.contract || null,
    type: event.type || event.topic || "contract_event",
    txHash: event.txHash || event.transactionHash || null,
    actor: attributed ? null : event.actor || event.signer || null,
    attribution: attributed ? attributionFor(event, { secret: attributionSecret, observedAt }) : null,
    payload: attributed ? withoutIdentity(rawPayload) : rawPayload,
    // #791: join key back to the submitting trace. Comes from the event's
    // `trace` envelope, or from a `traceparent` recorded off-chain at submit
    // time (Soroban itself carries no trace context). Absent → null, never a
    // fresh poll-time trace.
    traceparent,
    spanId: hop?.spanId ?? null,
    links: hop?.links ?? [],
    attributes: hopAttributes({
      dispatchId: event.dispatchId ?? event.requestId,
      txHash: event.txHash || event.transactionHash,
      ledgerSeq: event.ledger,
    }),
  };
}

function traceparentOf(event) {
  const fromEnvelope = extractTrace(event);
  if (fromEnvelope) return fromEnvelope.traceparent;
  return parseTraceparent(event.traceparent) ? event.traceparent.toLowerCase() : null;
}

/** Shallow copy with raw identity keys removed (non-object payloads pass through). */
function withoutIdentity(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const copy = { ...payload };
  for (const key of IDENTITY_KEYS) delete copy[key];
  return copy;
}

export class InMemoryAuditSink {
  constructor({ maxEntries = 10_000 } = {}) {
    this.maxEntries = maxEntries;
    this.events = [];
    this.ids = new Set();
  }

  async append(event) {
    if (this.ids.has(event.id)) return false;
    this.ids.add(event.id);
    this.events.push(event);
    while (this.events.length > this.maxEntries) {
      const removed = this.events.shift();
      this.ids.delete(removed.id);
    }
    return true;
  }

  latest(limit = 100) {
    return this.events.slice(-limit).reverse();
  }
}

export class ContractEventStreamer {
  constructor({
    fetchEvents,
    sink = new InMemoryAuditSink(),
    cursor = null,
    intervalMs = 5_000,
    normalize = normalizeContractEvent,
    onError = () => {},
    attributionSecret = null,
    query = null,
    consumerId = "audit-streamer",
  } = {}) {
    if (typeof fetchEvents !== "function") throw new Error("fetchEvents function is required");
    this.fetchEvents = fetchEvents;
    this.sink = sink;
    this.cursor = cursor;
    this.intervalMs = intervalMs;
    this.normalize = normalize;
    this.attributionSecret = attributionSecret;
    this.onError = onError;
    this.query = query;
    this.consumerId = consumerId;
    this.timer = null;
    this.running = false;
    this.offsetLoaded = false;
  }

  async restoreOffset() {
    if (!this.query || this.offsetLoaded) return;
    const offset = await loadAuditOffset(this.query, this.consumerId);
    if (offset?.last_ledger) {
      this.cursor = `${offset.last_ledger}:${offset.last_tx_hash || ""}:${offset.last_event_index ?? 0}`;
    }
    this.offsetLoaded = true;
  }

  async poll() {
    if (this.running) return { appended: 0, cursor: this.cursor };
    this.running = true;
    let appended = 0;
    try {
      await this.restoreOffset();
      const batch = await this.fetchEvents({ cursor: this.cursor });
      const events = Array.isArray(batch) ? batch : batch.events || [];
      let lastOffset = null;
      for (const raw of events) {
        const normalized = this.normalize(raw, { attributionSecret: this.attributionSecret });
        if (await this.sink.append(normalized)) appended++;
        this.cursor = raw.cursor || raw.pagingToken || normalized.id;
        lastOffset = {
          last_ledger: Number(raw.ledger ?? raw.ledgerSeq ?? raw.ledger_seq ?? 0),
          last_tx_hash: raw.txHash || raw.transactionHash || raw.tx_hash || null,
          last_event_index: Number.isInteger(raw.eventIndex) ? raw.eventIndex : (raw.event_index ?? null),
        };
      }
      if (!Array.isArray(batch) && batch.cursor) this.cursor = batch.cursor;
      if (this.query && lastOffset) {
        await persistAuditOffset(this.query, lastOffset, this.consumerId);
      }
      return { appended, cursor: this.cursor };
    } catch (err) {
      this.onError(err);
      throw err;
    } finally {
      this.running = false;
    }
  }

  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => {
      this.poll().catch(() => {});
    }, this.intervalMs);
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export function createAuditStreamer(options) {
  return new ContractEventStreamer(options);
}

export async function loadAuditOffset(query, consumerId = "audit-streamer") {
  const result = await query(
    `SELECT last_ledger, last_tx_hash, last_event_index, updated_at
     FROM audit_stream_offsets WHERE consumer_id = $1`,
    [consumerId],
  );
  return result.rows?.[0] ?? { last_ledger: 0, last_tx_hash: null, last_event_index: null };
}

export async function persistAuditOffset(query, offset, consumerId = "audit-streamer") {
  await query(
    `INSERT INTO audit_stream_offsets (consumer_id, last_ledger, last_tx_hash, last_event_index, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (consumer_id) DO UPDATE
       SET last_ledger = EXCLUDED.last_ledger,
           last_tx_hash = EXCLUDED.last_tx_hash,
           last_event_index = EXCLUDED.last_event_index,
           updated_at = NOW()`,
    [consumerId, offset.last_ledger ?? 0, offset.last_tx_hash ?? null, offset.last_event_index ?? null],
  );
}

export function streamerLagMs(lastUpdatedAt, now = Date.now()) {
  if (!lastUpdatedAt) return null;
  const ts = Date.parse(lastUpdatedAt);
  return Number.isFinite(ts) ? Math.max(0, now - ts) : null;
}

// ── ADR-020 dispatch shedding audit ────────────────────────────────────────
//
// Every message shed by the dispatch queue (or by federation overload control)
// is written here with a timestamp, tier and reason. The record is built from
// an allow-list of non-identifying fields only: no wallet, request id, note or
// responder address is ever copied into the row.

const dispatchShedSink = new InMemoryAuditSink();

/** Fields copied to an audit row. Anything not listed here cannot be logged. */
const SHED_ALLOWED_FIELDS = ["tier", "reason", "messageType"];

export function getDispatchShedSink() {
  return dispatchShedSink;
}

export async function latestDispatchShed(limit = 100) {
  return dispatchShedSink.latest(limit);
}

export function clearDispatchShed() {
  dispatchShedSink.events.length = 0;
  dispatchShedSink.ids.clear();
}

/**
 * Record one shed event. `event` may contain extra caller fields (requestId,
 * wallet, ...) but they are discarded before the row is normalized/stored.
 */
export async function recordDispatchShed(event = {}, now = Date.now()) {
  const observedAt = new Date(now).toISOString();
  const payload = {};
  for (const field of SHED_ALLOWED_FIELDS) {
    const value = event[field];
    if (typeof value === "string" && value.length <= 64) payload[field] = value;
  }
  payload.at = now;

  const row = normalizeContractEvent(
    {
      id: `dispatch-shed:${now}:${payload.tier || "unknown"}:${payload.reason || "unknown"}:${dispatchShedSink.events.length}`,
      source: "dispatch",
      observedAt,
      type: "dispatch_shed",
      topic: "dispatch_shed",
      payload,
    },
    { source: "dispatch_shed", observedAt, attributionSecret: null },
  );
  await dispatchShedSink.append(row);
  return row;
}

// Join receipts live in src/lib so the client can emit them too (#932).
export { createJoinReceipt, verifyJoinCompleteness } from '../../src/lib/joinReceipt.js';
