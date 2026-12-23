// Versioned outbox persistence for checkpoint submissions.
//
// - Schema v2 stores dispatch rows produced by submissionLifecycle.js.
// - v1 rows (e.g. status "submitting" with no timeout, or "failed" written
//   after a wallet disconnect) are migrated deterministically on load.
// - Anything unreadable is moved to a quarantine list instead of being
//   dropped: if secure-storage key rotation (ISP-007) made a replay payload
//   undecryptable, the raw record is preserved for recovery rather than
//   turning a race into permanent loss.
// - Every load and save deduplicates rows per dispatch UUID so concurrent
//   tabs / replay paths converge on one canonical row.

import {
  CHECKPOINT_STATES,
  RECONCILE_WINDOW_MS,
  SUBMISSION_SCHEMA_VERSION,
  canReplay,
  canRetry,
  createProvingRow,
  dedupeOutboxRows,
  deriveIdempotencyKey,
  deriveRecordIdempotencyKey,
  normalizeDispatchUuid,
  normalizeNullifier,
  classifyWalletError,
} from './submissionLifecycle.js';
import { sha256Hex } from './sha256.js';

export const OUTBOX_STORAGE_KEY = 'hp_checkpoint_outbox';
export const OUTBOX_QUARANTINE_KEY = `${OUTBOX_STORAGE_KEY}:quarantine`;
export const OUTBOX_SCHEMA_VERSION = SUBMISSION_SCHEMA_VERSION;
export const QUARANTINE_MAX_ENTRIES = 50;

let fallbackStorage = null;

export function createMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(String(key)) ? data.get(String(key)) : null;
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
    removeItem(key) {
      data.delete(String(key));
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    get length() {
      return data.size;
    },
  };
}

export function defaultStorage() {
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
  } catch {
    // Access to localStorage can throw in sandboxed frames / privacy modes.
  }
  if (!fallbackStorage) fallbackStorage = createMemoryStorage();
  return fallbackStorage;
}

function isoFromMs(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function toMs(value, fallback = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

const LEGACY_STATUS_MAP = Object.freeze({
  proving: CHECKPOINT_STATES.PROVING,
  proving_in_progress: CHECKPOINT_STATES.PROVING,
  ready: CHECKPOINT_STATES.READY,
  'ready-to-submit': CHECKPOINT_STATES.READY,
  queued: CHECKPOINT_STATES.READY,
  pending_submit: CHECKPOINT_STATES.READY,
  submitting: CHECKPOINT_STATES.SUBMITTED_PENDING,
  submitted: CHECKPOINT_STATES.SUBMITTED_PENDING,
  submitted_pending: CHECKPOINT_STATES.SUBMITTED_PENDING,
  'submitted-pending': CHECKPOINT_STATES.SUBMITTED_PENDING,
  confirmed: CHECKPOINT_STATES.CONFIRMED,
  recorded: CHECKPOINT_STATES.CONFIRMED,
  success: CHECKPOINT_STATES.CONFIRMED,
  failed: CHECKPOINT_STATES.FAILED_TERMINAL,
  'failed-terminal': CHECKPOINT_STATES.FAILED_TERMINAL,
  failed_terminal: CHECKPOINT_STATES.FAILED_TERMINAL,
  error: CHECKPOINT_STATES.FAILED_TERMINAL,
  terminal_error: CHECKPOINT_STATES.FAILED_TERMINAL,
});

function legacyDispatchUuid(raw, nullifier) {
  const direct = raw.dispatchUuid ?? raw.dispatchId ?? raw.dispatch_id ?? raw.uuid;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (typeof raw.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.id)) {
    return raw.id;
  }
  if (raw.id != null) {
    return `legacy-${sha256Hex(String(raw.id)).slice(0, 32)}`;
  }
  if (nullifier) {
    return `legacy-nf-${sha256Hex(String(nullifier)).slice(0, 32)}`;
  }
  return null;
}

/**
 * Migrate one raw row to the v2 schema.
 * Returns { ok: true, row, migrated } or { ok: false, reason }.
 * Never throws.
 */
export function migrateOutboxRow(raw, { now = Date.now() } = {}) {
  try {
    if (raw === null || raw === undefined) return { ok: false, reason: 'empty-row' };
    if (typeof raw === 'string') return { ok: false, reason: 'undecryptable-row' };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'malformed-row' };
    if (raw.encrypted === true || raw.ciphertext || raw.decryptionFailed) {
      return { ok: false, reason: 'encrypted-payload-undecryptable' };
    }

    const rawNullifier =
      raw.nullifier ?? raw.proofFingerprint ?? raw.proof_fingerprint ?? raw.proof_nullifier ?? null;
    let nullifier = null;
    if (rawNullifier !== null && rawNullifier !== undefined && rawNullifier !== '') {
      try {
        nullifier = normalizeNullifier(rawNullifier);
      } catch {
        return { ok: false, reason: 'invalid-nullifier' };
      }
    }

    const rawDispatch = legacyDispatchUuid(raw, nullifier);
    if (!rawDispatch) return { ok: false, reason: 'missing-dispatch-identity' };
    let dispatchUuid;
    try {
      dispatchUuid = normalizeDispatchUuid(rawDispatch);
    } catch {
      return { ok: false, reason: 'malformed-dispatch-uuid' };
    }

    const legacyStatus = String(raw.status ?? raw.state ?? '').trim().toLowerCase();
    let status = LEGACY_STATUS_MAP[legacyStatus] ?? (raw.status === undefined ? null : null);
    const legacyDisconnect = raw.walletDisconnected === true || raw.wallet_disconnected === true ||
      classifyWalletError(raw.lastError ?? raw.last_error ?? raw.error) === 'disconnected';
    // Older clients incorrectly marked a wallet/session disconnect terminal.
    // Restore it to the ambiguous state so chain finality can still be found.
    if (status === CHECKPOINT_STATES.FAILED_TERMINAL && legacyDisconnect) {
      status = CHECKPOINT_STATES.SUBMITTED_PENDING;
    }
    if (!status) return { ok: false, reason: `unknown-status:${legacyStatus || 'none'}` };

    if (status !== CHECKPOINT_STATES.PROVING && !nullifier) {
      return { ok: false, reason: 'missing-nullifier' };
    }

    const createdMs = toMs(raw.createdAt ?? raw.created_at, now);
    const updatedMs = toMs(raw.updatedAt ?? raw.updated_at, createdMs);

    const row = createProvingRow({
      dispatchUuid,
      scope: raw.scope ?? '',
      campaignId: raw.campaignId ?? raw.campaign_id ?? '',
      action: raw.action ?? '',
      address: raw.address ?? raw.wallet ?? '',
      retryContext: raw.retryContext ?? raw.retry_context ?? null,
      now: createdMs,
    });

    row.status = status;
    row.createdAt = isoFromMs(createdMs);
    row.updatedAt = isoFromMs(updatedMs);
    row.nullifier = nullifier;
    row.hash = normalizedHash(raw.hash ?? raw.txHash ?? raw.tx_hash) ?? null;
    row.ledger = raw.ledger ?? raw.ledgerSequence ?? raw.ledger_sequence ?? null;
    row.pollCount = Number.isFinite(Number(raw.pollCount ?? raw.poll_count)) ? Number(raw.pollCount ?? raw.poll_count) : 0;
    row.retryCount = Number.isFinite(Number(raw.retryCount ?? raw.retry_count)) ? Number(raw.retryCount ?? raw.retry_count) : 0;
    row.attempts = Number.isFinite(Number(raw.attempts)) ? Number(raw.attempts) : (row.hash ? 1 : 0);
    row.lastError = raw.lastError ?? raw.last_error ?? raw.error ?? null;
    row.walletDisconnected = raw.walletDisconnected === true || raw.wallet_disconnected === true;
    row.reconcileExpired = raw.reconcileExpired === true;
    row.retryable = false;
    row.attemptedHashes = Array.isArray(raw.attemptedHashes)
      ? raw.attemptedHashes.map(h => String(h).toLowerCase())
      : (row.hash ? [row.hash] : []);

    let migrated = false;

    if (nullifier) {
      const canonicalKey = deriveIdempotencyKey({ dispatchUuid, nullifier });
      const storedKey = raw.idempotencyKey ?? raw.idempotency_key ?? null;
      if (storedKey && storedKey !== canonicalKey) migrated = true;
      if (!storedKey) migrated = true;
      row.idempotencyKey = canonicalKey;
      row.recordIdempotencyKey = deriveRecordIdempotencyKey({ dispatchUuid, nullifier });
    }

    if (status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
      // v1 "submitting" rows had no timeout. Give them a bounded window from
      // their last update so reload does not resubmit forever.
      const windowMs = Number(raw.reconcileWindowMs) > 0
        ? Number(raw.reconcileWindowMs)
        : RECONCILE_WINDOW_MS;
      const existingDeadline = Number(raw.reconcileBy ?? raw.reconcile_by);
      row.reconcileBy = Number.isFinite(existingDeadline) && existingDeadline > 0
        ? existingDeadline
        : updatedMs + windowMs;
      row.submitState = row.hash ? 'accepted' : 'in-flight';
      row.reconcileExpired = raw.reconcileExpired === true || now >= row.reconcileBy;
      row.retryable = row.reconcileExpired;
      if (!raw.lastHorizonStatus) row.lastHorizonStatus = null;
      migrated = migrated || raw.schemaVersion !== OUTBOX_SCHEMA_VERSION ||
        legacyStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING ||
        raw.retryable !== row.retryable ||
        raw.reconcileExpired !== row.reconcileExpired ||
        raw.submitState !== row.submitState ||
        Number(raw.reconcileBy ?? raw.reconcile_by) !== row.reconcileBy;
    }

    if (status === CHECKPOINT_STATES.CONFIRMED) {
      const storedConfirmed = normalizedHash(raw.confirmedHash ?? raw.confirmed_hash);
      row.confirmedHash = storedConfirmed ?? row.hash ?? null;
      row.finalized = raw.finalized === true || row.confirmedHash != null;
      row.confirmedAt = raw.confirmedAt ?? raw.confirmed_at ?? isoFromMs(updatedMs);
      migrated = migrated || !storedConfirmed;
    }

    if (status === CHECKPOINT_STATES.FAILED_TERMINAL) {
      row.failedAt = raw.failedAt ?? raw.failed_at ?? isoFromMs(updatedMs);
      row.failedHash = normalizedHash(raw.failedHash) ?? row.hash ?? null;
      if (!row.lastError) row.lastError = 'Legacy outbox row failed';
      migrated = migrated || row.walletDisconnected;
    }

    if (status === CHECKPOINT_STATES.READY && row.hash) {
      row.attemptedHashes = [...new Set([...row.attemptedHashes, row.hash])];
      row.hash = null;
    }

    // Record-phase fields (if a partially-migrated replica stored them).
    const legacyRecordStatus = raw.recordStatus ? LEGACY_STATUS_MAP[String(raw.recordStatus).toLowerCase()] : null;
    if (legacyRecordStatus) {
      row.recordStatus = legacyRecordStatus;
      row.recordHash = normalizedHash(raw.recordHash) ?? null;
      row.recordConfirmedHash = normalizedHash(raw.recordConfirmedHash) ?? null;
      row.recordLedger = raw.recordLedger ?? null;
      row.recordRetryable = raw.recordRetryable === true;
      row.recordReconcileBy = Number.isFinite(Number(raw.recordReconcileBy)) ? Number(raw.recordReconcileBy) : null;
      row.recordAttemptedHashes = Array.isArray(raw.recordAttemptedHashes)
        ? raw.recordAttemptedHashes.map(h => String(h).toLowerCase())
        : [];
    }

    row.schemaVersion = OUTBOX_SCHEMA_VERSION;
    return { ok: true, row, migrated };
  } catch (err) {
    return { ok: false, reason: `migration-error:${err?.message || 'unknown'}` };
  }
}

function normalizedHash(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

/**
 * Create an outbox store bound to a Storage-like backend.
 */
export function createOutboxStore({
  storage = defaultStorage(),
  now = () => Date.now(),
  storageKey = OUTBOX_STORAGE_KEY,
  quarantineKey = OUTBOX_QUARANTINE_KEY,
} = {}) {
  let activeStorage = storage;

  function switchToFallback() {
    if (!fallbackStorage) fallbackStorage = createMemoryStorage();
    activeStorage = fallbackStorage;
    return activeStorage;
  }

  function safeGet(key) {
    try {
      return activeStorage.getItem(key);
    } catch {
      return switchToFallback().getItem(key);
    }
  }

  function safeSet(key, value) {
    try {
      activeStorage.setItem(key, value);
    } catch {
      switchToFallback().setItem(key, value);
    }
  }

  function readQuarantine() {
    const text = safeGet(quarantineKey);
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [{ raw: text, reason: 'corrupt-quarantine', quarantinedAt: isoFromMs(now()) }];
    }
  }

  function appendQuarantine(entries) {
    if (!entries || entries.length === 0) return;
    const existing = readQuarantine();
    const next = [...existing, ...entries.map(entry => ({
      raw: typeof entry.raw === 'string' ? entry.raw : JSON.stringify(entry.raw ?? null),
      reason: entry.reason || 'unknown',
      quarantinedAt: isoFromMs(now()),
    }))].slice(-QUARANTINE_MAX_ENTRIES);
    safeSet(quarantineKey, JSON.stringify(next));
  }

  function save(rows) {
    const deduped = dedupeOutboxRows(rows || []);
    const envelope = {
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      savedAt: isoFromMs(now()),
      rows: deduped,
    };
    safeSet(storageKey, JSON.stringify(envelope));
    if (!isDurable()) {
      const error = new Error('Checkpoint outbox is using volatile memory storage');
      error.code = 'OUTBOX_NOT_DURABLE';
      throw error;
    }
    return deduped;
  }

  function isDurable() {
    return activeStorage !== fallbackStorage;
  }

  function load() {
    const text = safeGet(storageKey);
    if (text === null || text === undefined || text === '') {
      return { rows: [], migrated: false, quarantined: [] };
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      const entry = { raw: text, reason: 'corrupt-json' };
      appendQuarantine([entry]);
      return { rows: [], migrated: true, quarantined: [entry] };
    }

    let rawRows;
    let version;
    if (Array.isArray(parsed)) {
      rawRows = parsed;
      version = 1;
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.rows)) {
      rawRows = parsed.rows;
      version = parsed.schemaVersion ?? parsed.version ?? 1;
    } else {
      const entry = { raw: text, reason: 'unrecognized-outbox-envelope' };
      appendQuarantine([entry]);
      return { rows: [], migrated: true, quarantined: [entry] };
    }

    const rows = [];
    const quarantined = [];
    let migratedCount = 0;

    for (const raw of rawRows) {
      const result = migrateOutboxRow(raw, { now: now() });
      if (!result.ok) {
        quarantined.push({ raw, reason: result.reason });
        continue;
      }
      if (result.migrated || version !== OUTBOX_SCHEMA_VERSION) migratedCount += 1;
      rows.push(result.row);
    }

    const deduped = dedupeOutboxRows(rows);
    if (quarantined.length > 0) appendQuarantine(quarantined);

    const migrationNeeded =
      version !== OUTBOX_SCHEMA_VERSION ||
      migratedCount > 0 ||
      quarantined.length > 0 ||
      deduped.length !== rawRows.length;

    if (migrationNeeded) save(deduped);

    return {
      rows: deduped,
      migrated: migrationNeeded,
      quarantined,
    };
  }

  function list() {
    return load().rows;
  }

  function find(predicate) {
    return list().find(predicate) || null;
  }

  function getByDispatch(dispatchUuid) {
    return find(row => row.dispatchUuid === dispatchUuid);
  }

  function getByIdempotencyKey(idempotencyKey) {
    return find(row => row.idempotencyKey === idempotencyKey);
  }

  function getByRecordIdempotencyKey(idempotencyKey) {
    return find(row => row.recordIdempotencyKey === idempotencyKey);
  }

  function upsert(row) {
    if (!row || typeof row !== 'object') throw new Error('Outbox row is required');
    const { rows } = load();
    const deduped = save([...rows, row]);
    return deduped.find(item =>
      row.dispatchUuid
        ? item.dispatchUuid === row.dispatchUuid
        : (row.idempotencyKey && item.idempotencyKey === row.idempotencyKey),
    ) || row;
  }

  function update(dispatchUuid, updater) {
    if (typeof updater !== 'function') throw new Error('Outbox updater must be a function');
    const { rows } = load();
    const index = rows.findIndex(row => row.dispatchUuid === dispatchUuid);
    if (index === -1) return null;
    const next = updater(rows[index]);
    if (!next) return null;
    if (next.dispatchUuid !== dispatchUuid) {
      throw new Error('Outbox updater must not change dispatchUuid');
    }
    const nextRows = [...rows];
    nextRows[index] = next;
    const deduped = save(nextRows);
    return deduped.find(row => row.dispatchUuid === dispatchUuid) || null;
  }

  function remove(dispatchUuid) {
    const { rows } = load();
    const next = rows.filter(row => row.dispatchUuid !== dispatchUuid);
    if (next.length !== rows.length) {
      save(next);
      return true;
    }
    return false;
  }

  function pending() {
    return list().filter(row => row.status === CHECKPOINT_STATES.SUBMITTED_PENDING);
  }

  function replayable(at = now()) {
    return list().filter(row => canReplay(row, at));
  }

  function retryable(at = now()) {
    return list().filter(row => canRetry(row, at));
  }

  function quarantine() {
    return readQuarantine();
  }

  function clear() {
    try {
      activeStorage.removeItem(storageKey);
      activeStorage.removeItem(quarantineKey);
    } catch {
      if (fallbackStorage) {
        fallbackStorage.removeItem(storageKey);
        fallbackStorage.removeItem(quarantineKey);
      }
    }
  }

  return {
    storageKey,
    quarantineKey,
    isDurable,
    load,
    save,
    list,
    upsert,
    update,
    remove,
    getByDispatch,
    getByIdempotencyKey,
    getByRecordIdempotencyKey,
    pending,
    replayable,
    retryable,
    quarantine,
    clear,
  };
}
