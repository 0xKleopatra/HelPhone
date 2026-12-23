// Checkpoint submission lifecycle — pure state machine + identity helpers.
//
// A dispatch is anchored to one deterministic idempotency key derived from
// (dispatch UUID, nullifier). That key survives retries, wallet disconnects,
// tab reloads and service-worker replays, so every actor converges on a single
// outbox row instead of creating a second checkpoint with a fresh nullifier.
//
// Lifecycle:
//
//   proving ──proof ready──▶ ready-to-submit ──submit started──▶ submitted-pending
//                                    ▲                                   │
//                                    │ user rejected (pre-sign)          ├─ Horizon success ─▶ confirmed
//                                    └───────────────────────────────────┤
//                                                                        ├─ Horizon failed  ─▶ failed-terminal
//                                                                        ├─ wallet disconnect ▶ submitted-pending (unchanged)
//                                                                        └─ reconcile window expires ─▶ retryable
//
// After the primary dispatch confirms, the proof-record checkpoint phase runs
// a second, independently keyed `record*` lifecycle on the same row. Its key is
// derived from the same (dispatch UUID, nullifier) pair with a record domain
// separator so the two transactions can never collide or be confused.
//
// This module is intentionally dependency-free and synchronous so it can be
// imported by the React app, tests, service-worker replay scripts and the
// benchmark harness alike.

import { sha256Hex } from './sha256.js';
import { isValidTxHash, normalizeTxHash } from './finality.js';

export const CHECKPOINT_STATES = Object.freeze({
  PROVING: 'proving',
  READY: 'ready-to-submit',
  SUBMITTED_PENDING: 'submitted-pending',
  CONFIRMED: 'confirmed',
  FAILED_TERMINAL: 'failed-terminal',
});

export const TERMINAL_STATUSES = Object.freeze([
  CHECKPOINT_STATES.CONFIRMED,
  CHECKPOINT_STATES.FAILED_TERMINAL,
]);

export const SUBMISSION_SCHEMA_VERSION = 2;
export const IDEMPOTENCY_NAMESPACE = 'hp-checkpoint-idem-v1';
export const RECORD_IDEMPOTENCY_NAMESPACE = 'hp-checkpoint-record-idem-v1';
export const RECONCILE_WINDOW_MS = 10 * 60 * 1000;
export const MAX_SUBMIT_ATTEMPTS = 3;
export const DEFAULT_HASH_CHAIN_ID = 'testnet';

// BN254 scalar field prime — matches the Noir circuit and aegis_vault contract.
export const BN254_FIELD_PRIME =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

const DISPATCH_UUID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX_STRING_RE = /^(?:0x)?[0-9a-f]+$/i;

// ── Small utilities ─────────────────────────────────────────────────────────

function iso(at) {
  const ms = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
  return new Date(ms).toISOString();
}

function epochMs(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (at instanceof Date) return at.getTime();
  if (typeof at === 'string') {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function cloneRow(row) {
  if (!row || typeof row !== 'object') throw new Error('Outbox row is required');
  return { ...row };
}

// ── Identity ────────────────────────────────────────────────────────────────

/**
 * Canonicalize a proof nullifier to a decimal string in the BN254 field.
 * Accepts decimal strings, bigints, safe integers, 32-byte arrays and 0x-hex.
 */
export function normalizeNullifier(raw) {
  let value;
  if (typeof raw === 'bigint') {
    value = raw;
  } else if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error('Nullifier number must be a non-negative safe integer');
    }
    value = BigInt(raw);
  } else if (raw instanceof Uint8Array) {
    if (raw.length === 0) throw new Error('Nullifier bytes must not be empty');
    const hex = Array.from(raw, b => b.toString(16).padStart(2, '0')).join('');
    value = BigInt(`0x${hex}`);
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw new Error('Nullifier is required');
    if (HEX_STRING_RE.test(text) || /^\d+$/.test(text)) {
      value = BigInt(text);
    } else {
      throw new Error('Nullifier has an unsupported format');
    }
  } else {
    throw new Error('Nullifier is required');
  }

  if (value < 0n) throw new Error('Nullifier must be non-negative');
  // Nullifiers are field elements: canonicalize modulo the BN254 scalar field.
  return (value % BN254_FIELD_PRIME).toString(10);
}

export function normalizeDispatchUuid(raw) {
  if (typeof raw !== 'string') throw new Error('Dispatch UUID is required');
  if (/[\r\n]/.test(raw)) throw new Error('Dispatch UUID is malformed');
  const trimmed = raw.trim();
  if (!DISPATCH_UUID_RE.test(trimmed)) {
    throw new Error('Dispatch UUID is malformed');
  }
  return trimmed;
}

/**
 * Generate a dispatch UUID. Uses crypto.randomUUID when available, with a
 * getRandomValues fallback for older/insecure contexts.
 */
export function newDispatchUuid() {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Deterministic idempotency key for a checkpoint submission.
 * key = sha256(namespace : dispatchUuid : canonicalNullifier)
 */
export function deriveIdempotencyKey({ dispatchUuid, nullifier } = {}) {
  const uuid = normalizeDispatchUuid(dispatchUuid);
  const canonicalNullifier = normalizeNullifier(nullifier);
  return sha256Hex(`${IDEMPOTENCY_NAMESPACE}:${uuid}:${canonicalNullifier}`);
}

/**
 * Deterministic idempotency key for the proof-record checkpoint transaction
 * that follows a confirmed primary dispatch. Same inputs as the primary key,
 * distinct domain separator.
 */
export function deriveRecordIdempotencyKey({ dispatchUuid, nullifier } = {}) {
  const uuid = normalizeDispatchUuid(dispatchUuid);
  const canonicalNullifier = normalizeNullifier(nullifier);
  return sha256Hex(`${RECORD_IDEMPOTENCY_NAMESPACE}:${uuid}:${canonicalNullifier}`);
}

/**
 * Attach deterministic submission identity to a proving output.
 * Never mutates the input proof.
 */
export function withSubmissionIdentity(proof, { dispatchUuid } = {}) {
  if (!proof || typeof proof !== 'object') throw new Error('Proof output is required');
  const uuid = normalizeDispatchUuid(dispatchUuid);
  const nullifier = normalizeNullifier(proof.nullifier);
  return {
    ...proof,
    dispatchUuid: uuid,
    nullifier,
    idempotencyKey: deriveIdempotencyKey({ dispatchUuid: uuid, nullifier }),
    recordIdempotencyKey: deriveRecordIdempotencyKey({ dispatchUuid: uuid, nullifier }),
  };
}

// ── Row construction ────────────────────────────────────────────────────────

function baseRow({ dispatchUuid, scope = '', campaignId = '', action = '', address = '', retryContext = null, now = Date.now() } = {}) {
  const at = epochMs(now);
  const uuid = normalizeDispatchUuid(dispatchUuid);
  return {
    schemaVersion: SUBMISSION_SCHEMA_VERSION,
    dispatchUuid: uuid,
    idempotencyKey: null,
    recordIdempotencyKey: null,
    nullifier: null,
    status: CHECKPOINT_STATES.PROVING,
    submitState: null,
    scope,
    campaignId,
    action,
    address,
    retryContext,
    hash: null,
    confirmedHash: null,
    ledger: null,
    finalized: false,
    attempts: 0,
    attemptedHashes: [],
    pollCount: 0,
    retryCount: 0,
    retryable: false,
    reconcileExpired: false,
    reconcileBy: null,
    walletDisconnected: false,
    lastError: null,
    lastHorizonStatus: null,
    receipt: null,
    createdAt: iso(at),
    updatedAt: iso(at),
    submittedAt: null,
    confirmedAt: null,
    failedAt: null,
    failedHash: null,
    // Proof-record checkpoint phase (second transaction)
    recordStatus: null,
    recordSubmitState: null,
    recordHash: null,
    recordConfirmedHash: null,
    recordLedger: null,
    recordFinalized: false,
    recordAttempts: 0,
    recordAttemptedHashes: [],
    recordPollCount: 0,
    recordRetryCount: 0,
    recordRetryable: false,
    recordReconcileExpired: false,
    recordReconcileBy: null,
    recordWalletDisconnected: false,
    recordLastError: null,
    recordLastHorizonStatus: null,
    recordSubmittedAt: null,
    recordConfirmedAt: null,
    recordFailedAt: null,
  };
}

/**
 * Create a fresh outbox row in the `proving` state. The idempotency key is
 * attached later by `applyProofReady` once the circuit returns the nullifier.
 */
export function createProvingRow(options = {}) {
  return baseRow(options);
}

/**
 * Create a ready-to-submit row directly (when proof generation and dispatch
 * identity are already available, e.g. replay fixtures).
 */
export function createReadyRow({ nullifier, ...options } = {}) {
  const row = baseRow(options);
  return applyProofReady(row, { nullifier, now: options.now ?? Date.now() });
}

/**
 * Convenience: full ready row from dispatch UUID + nullifier.
 * Equivalent to createProvingRow followed by applyProofReady.
 */
export function createOutboxRow({ dispatchUuid, nullifier, ...rest } = {}) {
  return createReadyRow({ dispatchUuid, nullifier, ...rest });
}

// ── Primary phase transitions ───────────────────────────────────────────────

/**
 * Attach the nullifier returned by the prover and derive both idempotency keys.
 * The nullifier is immutable for a given dispatch: re-proving must reuse the
 * same nullifier (persisted secret), and a conflicting one is rejected loudly.
 */
export function applyProofReady(row, { nullifier, now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  const canonical = normalizeNullifier(nullifier);

  if (next.nullifier && next.nullifier !== canonical) {
    const err = new Error('Nullifier is immutable for a dispatch once assigned');
    err.code = 'NULLIFIER_CONFLICT';
    err.existingNullifier = next.nullifier;
    err.incomingNullifier = canonical;
    throw err;
  }
  if (next.status !== CHECKPOINT_STATES.PROVING && next.status !== CHECKPOINT_STATES.READY) {
    const err = new Error(`Cannot attach proof in state ${next.status}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }

  next.nullifier = canonical;
  next.idempotencyKey = deriveIdempotencyKey({ dispatchUuid: next.dispatchUuid, nullifier: canonical });
  next.recordIdempotencyKey = deriveRecordIdempotencyKey({ dispatchUuid: next.dispatchUuid, nullifier: canonical });
  next.status = CHECKPOINT_STATES.READY;
  next.updatedAt = iso(at);
  return next;
}

/**
 * Mark the start of a wallet submission. Moves ready-to-submit to
 * submitted-pending *before* the wallet is prompted so that a disconnect or
 * crash mid-signing leaves an explicit ambiguous record instead of collapsing
 * to failed.
 */
export function beginSubmit(row, { now = Date.now(), reconcileWindowMs = RECONCILE_WINDOW_MS } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.status === CHECKPOINT_STATES.SUBMITTED_PENDING) return next;
  if (next.status !== CHECKPOINT_STATES.READY) {
    const err = new Error(`Cannot start submission from state ${next.status}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  next.status = CHECKPOINT_STATES.SUBMITTED_PENDING;
  next.submitState = 'in-flight';
  next.reconcileBy = at + Math.max(0, Number(reconcileWindowMs) || RECONCILE_WINDOW_MS);
  next.reconcileExpired = false;
  next.retryable = false;
  next.walletDisconnected = false;
  next.lastError = null;
  next.lastHorizonStatus = null;
  next.pollCount = 0;
  next.submittedAt = iso(at);
  next.updatedAt = iso(at);
  return next;
}

/**
 * Record the transaction hash returned by RPC/Horizon after the wallet signed.
 * A different hash for an already-accepted attempt is a duplicate submission
 * and is rejected — use reconciliation instead of resubmitting.
 */
export function applySubmitAccepted(row, { hash, now = Date.now(), reconcileWindowMs = RECONCILE_WINDOW_MS } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) {
    const err = new Error(`Cannot accept submission in state ${next.status}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  const normalizedHash = normalizeTxHash(hash);

  if (next.hash && next.hash !== normalizedHash) {
    const err = new Error('Duplicate submission detected for the same dispatch idempotency key');
    err.code = 'DUPLICATE_SUBMISSION';
    err.existingHash = next.hash;
    err.incomingHash = normalizedHash;
    err.idempotencyKey = next.idempotencyKey;
    throw err;
  }
  if (next.hash === normalizedHash) return next;

  next.hash = normalizedHash;
  next.submitState = 'accepted';
  next.attempts += 1;
  if (!next.attemptedHashes.includes(normalizedHash)) {
    next.attemptedHashes = [...next.attemptedHashes, normalizedHash];
  }
  next.walletDisconnected = false;
  next.lastError = null;
  next.reconcileBy = at + Math.max(0, Number(reconcileWindowMs) || RECONCILE_WINDOW_MS);
  next.updatedAt = iso(at);
  return next;
}

/**
 * Wallet-kit disconnect observed during submission. NEVER maps to failure:
 *   - ready-to-submit: stays ready-to-submit with walletDisconnected flag;
 *   - submitted-pending: stays submitted-pending so Horizon reconciliation
 *     can confirm the already-signed transaction when the wallet reconnects
 *     (or never does);
 *   - terminal rows are left untouched.
 */
export function applyWalletDisconnected(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (TERMINAL_STATUSES.includes(next.status)) return next;
  next.walletDisconnected = true;
  next.lastError = String(error || 'Wallet disconnected during submission');
  next.updatedAt = iso(at);
  return next;
}

/**
 * Ambiguous non-wallet failure after submission started (e.g. network timeout
 * while reading the RPC response). The transaction may or may not exist, so
 * the row stays `submitted-pending` and the bounded reconcile window governs
 * whether a retry becomes available.
 */
export function applySubmitUnknown(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (TERMINAL_STATUSES.includes(next.status)) return next;
  if (next.status === CHECKPOINT_STATES.SUBMITTED_PENDING && next.hash) {
    // A hash was already accepted; never downgrade or resubmit automatically.
    next.lastError = String(error || 'Submission confirmation pending');
    next.updatedAt = iso(at);
    return next;
  }
  if (next.status === CHECKPOINT_STATES.READY) {
    next.status = CHECKPOINT_STATES.SUBMITTED_PENDING;
    next.submitState = 'in-flight';
    next.reconcileBy = at + RECONCILE_WINDOW_MS;
    next.submittedAt = iso(at);
  }
  next.lastError = String(error || 'Submission outcome unknown — reconciling');
  next.updatedAt = iso(at);
  return next;
}

/**
 * The wallet rejected the request before anything was signed (user denial).
 * Safe to return to ready-to-submit without burning the nullifier.
 */
export function applySubmitRejected(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) {
    const err = new Error(`Cannot reject submission in state ${next.status}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  if (next.hash) {
    const err = new Error('Cannot map a rejection to a transaction that was already accepted');
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  next.status = CHECKPOINT_STATES.READY;
  next.submitState = null;
  next.reconcileBy = null;
  next.retryable = false;
  next.reconcileExpired = false;
  next.walletDisconnected = false;
  next.lastError = String(error || 'Wallet rejected the request');
  next.updatedAt = iso(at);
  return next;
}

/**
 * Apply a Horizon (or RPC) finality observation to a row.
 *
 * @param {object} row
 * @param {object} observation
 * @param {string} [observation.hash]
 * @param {'success'|'failed'|'not_found'|'error'|'pending'} [observation.outcome]
 * @param {boolean} [observation.successful]  Horizon `successful` field alias
 * @param {number|null} [observation.ledger]
 * @param {string} [observation.idempotencyKey] Receipt key; mismatches are ignored
 * @param {number} [observation.now]
 */
export function applyHorizonResult(row, {
  hash,
  outcome,
  successful,
  ledger = null,
  idempotencyKey,
  now = Date.now(),
  error,
} = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);

  // Receipt matching is by idempotency key, never by raw hash equality.
  if (idempotencyKey && next.idempotencyKey && idempotencyKey !== next.idempotencyKey) {
    return next;
  }

  let resolved = outcome;
  if (!resolved) {
    if (successful === true) resolved = 'success';
    else if (successful === false) resolved = 'failed';
  }

  if (next.status === CHECKPOINT_STATES.CONFIRMED || next.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }

  if (resolved === 'success') {
    if (next.status === CHECKPOINT_STATES.PROVING) return next;
    if (next.status === CHECKPOINT_STATES.READY && next.idempotencyKey === null) return next;
    if (!isValidTxHash(hash)) {
      const err = new Error('Invalid Stellar transaction hash in finality result');
      err.code = 'INVALID_HASH';
      throw err;
    }
    const confirmedHash = normalizeTxHash(hash);
    const normalizedLedger = ledger === null || ledger === undefined ? null : Number(ledger);
    next.status = CHECKPOINT_STATES.CONFIRMED;
    next.submitState = 'confirmed';
    next.hash = next.hash || confirmedHash;
    next.confirmedHash = confirmedHash;
    if (!next.attemptedHashes.includes(confirmedHash)) {
      next.attemptedHashes = [...next.attemptedHashes, confirmedHash];
    }
    next.ledger = Number.isFinite(normalizedLedger) && normalizedLedger >= 0 ? Math.trunc(normalizedLedger) : (next.ledger ?? null);
    next.finalized = true;
    next.retryable = false;
    next.reconcileExpired = false;
    next.reconcileBy = null;
    next.lastHorizonStatus = 'success';
    next.lastError = null;
    next.confirmedAt = iso(at);
    next.updatedAt = iso(at);
    return next;
  }

  if (resolved === 'failed') {
    if (next.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) return next;
    const failedHash = isValidTxHash(hash) ? normalizeTxHash(hash) : next.hash;
    next.status = CHECKPOINT_STATES.FAILED_TERMINAL;
    next.submitState = 'failed';
    next.finalized = true;
    next.retryable = false;
    next.reconcileExpired = false;
    next.reconcileBy = null;
    next.failedHash = failedHash;
    next.lastHorizonStatus = 'failed';
    next.lastError = `Transaction ${failedHash || ''} failed on-chain`.replace(/\s+/g, ' ').trim();
    next.failedAt = iso(at);
    next.updatedAt = iso(at);
    return next;
  }

  if (resolved === 'not_found' || resolved === 'error' || resolved === 'pending') {
    if (next.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) return next;
    next.lastHorizonStatus = resolved;
    next.pollCount += 1;
    if (error) next.lastError = String(error);
    if (next.reconcileBy != null && at >= next.reconcileBy) {
      next.reconcileExpired = true;
      next.retryable = true;
    }
    next.updatedAt = iso(at);
    return next;
  }

  return next;
}

export function isTerminal(row) {
  return !!row && TERMINAL_STATUSES.includes(row.status);
}

/**
 * Whether a row may be retried with the SAME nullifier and idempotency key.
 * Never true for confirmed rows, on-chain failures, or pending submissions
 * whose confirmation window is still open.
 */
export function canRetry(row, now = Date.now()) {
  if (!row) return false;
  const at = epochMs(now);
  if (row.status === CHECKPOINT_STATES.READY) return true;
  if (row.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) return false;
  const expired = row.reconcileExpired === true || (row.reconcileBy != null && at >= row.reconcileBy);
  if (!row.hash) return expired;
  return expired && row.lastHorizonStatus === 'not_found';
}

/**
 * Whether a service-worker/replay path may (re)submit this row. Replay is only
 * safe when the row never produced an accepted hash, or the accepted hash was
 * definitively not found on Horizon after the reconcile window.
 */
export function canReplay(row, now = Date.now()) {
  return canRetry(row, now);
}

export function shouldReconcile(row) {
  return row?.status === CHECKPOINT_STATES.SUBMITTED_PENDING;
}

/**
 * Reset a retryable row to ready-to-submit. Keeps the same nullifier and
 * idempotency key; records previous hashes for audit and duplicate detection.
 */
export function applyRetryRequested(row, { now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (!canRetry(next, at)) {
    const err = new Error(`Row is not retryable in state ${next.status}`);
    err.code = 'NOT_RETRYABLE';
    throw err;
  }
  if (next.hash && !next.attemptedHashes.includes(next.hash)) {
    next.attemptedHashes = [...next.attemptedHashes, next.hash];
  }
  next.status = CHECKPOINT_STATES.READY;
  next.submitState = null;
  next.hash = null;
  next.reconcileBy = null;
  next.retryable = false;
  next.reconcileExpired = false;
  next.walletDisconnected = false;
  next.lastHorizonStatus = null;
  next.pollCount = 0;
  next.retryCount += 1;
  next.updatedAt = iso(at);
  return next;
}

/**
 * Explicit terminal failure for a deterministic rejection (e.g. a contract
 * error during simulation). Never called for wallet disconnects.
 */
export function markFailedTerminal(row, { reason = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (TERMINAL_STATUSES.includes(next.status)) return next;
  next.status = CHECKPOINT_STATES.FAILED_TERMINAL;
  next.submitState = 'failed';
  next.finalized = true;
  next.retryable = false;
  next.reconcileExpired = false;
  next.reconcileBy = null;
  next.lastError = String(reason || 'Submission failed');
  next.failedAt = iso(at);
  next.updatedAt = iso(at);
  return next;
}

// ── Record phase transitions (proof-record checkpoint transaction) ──────────
//
// The record phase starts only after the primary dispatch is confirmed and
// has its own status mirror (`record*` fields) driven by the same semantics.

export function beginRecord(row, { now = Date.now(), reconcileWindowMs = RECONCILE_WINDOW_MS } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.status !== CHECKPOINT_STATES.CONFIRMED) {
    const err = new Error('Record phase requires a confirmed primary dispatch');
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  if (next.recordStatus === CHECKPOINT_STATES.CONFIRMED || next.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }
  if (next.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING) return next;

  next.recordStatus = CHECKPOINT_STATES.SUBMITTED_PENDING;
  next.recordSubmitState = 'in-flight';
  next.recordReconcileBy = at + Math.max(0, Number(reconcileWindowMs) || RECONCILE_WINDOW_MS);
  next.recordReconcileExpired = false;
  next.recordRetryable = false;
  next.recordWalletDisconnected = false;
  next.recordLastError = null;
  next.recordLastHorizonStatus = null;
  next.recordPollCount = 0;
  next.recordSubmittedAt = iso(at);
  next.updatedAt = iso(at);
  return next;
}

export function applyRecordAccepted(row, { hash, now = Date.now(), reconcileWindowMs = RECONCILE_WINDOW_MS } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) {
    const err = new Error(`Cannot accept record submission in state ${next.recordStatus}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  const normalizedHash = normalizeTxHash(hash);
  if (next.recordHash && next.recordHash !== normalizedHash) {
    const err = new Error('Duplicate record checkpoint detected');
    err.code = 'DUPLICATE_SUBMISSION';
    err.existingHash = next.recordHash;
    err.incomingHash = normalizedHash;
    throw err;
  }
  if (next.recordHash === normalizedHash) return next;

  next.recordHash = normalizedHash;
  next.recordSubmitState = 'accepted';
  next.recordAttempts += 1;
  if (!next.recordAttemptedHashes.includes(normalizedHash)) {
    next.recordAttemptedHashes = [...next.recordAttemptedHashes, normalizedHash];
  }
  next.recordWalletDisconnected = false;
  next.recordLastError = null;
  next.recordReconcileBy = at + Math.max(0, Number(reconcileWindowMs) || RECONCILE_WINDOW_MS);
  next.updatedAt = iso(at);
  return next;
}

export function applyRecordWalletDisconnected(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.recordStatus === CHECKPOINT_STATES.CONFIRMED || next.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }
  next.recordWalletDisconnected = true;
  next.recordLastError = String(error || 'Wallet disconnected during checkpoint record');
  if (!next.recordStatus) next.recordStatus = CHECKPOINT_STATES.READY;
  next.updatedAt = iso(at);
  return next;
}

export function applyRecordUnknown(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.recordStatus === CHECKPOINT_STATES.CONFIRMED || next.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }
  next.recordLastError = String(error || 'Checkpoint record outcome unknown — reconciling');
  if (!next.recordStatus) next.recordStatus = CHECKPOINT_STATES.SUBMITTED_PENDING;
  if (next.recordStatus === CHECKPOINT_STATES.READY) {
    next.recordStatus = CHECKPOINT_STATES.SUBMITTED_PENDING;
    next.recordSubmitState = 'in-flight';
    next.recordReconcileBy = at + RECONCILE_WINDOW_MS;
    next.recordSubmittedAt = iso(at);
  }
  next.updatedAt = iso(at);
  return next;
}

export function applyRecordRejected(row, { error = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) {
    const err = new Error(`Cannot reject record submission in state ${next.recordStatus}`);
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  if (next.recordHash) {
    const err = new Error('Cannot reject a record transaction that was already accepted');
    err.code = 'INVALID_TRANSITION';
    throw err;
  }
  next.recordStatus = CHECKPOINT_STATES.READY;
  next.recordSubmitState = null;
  next.recordReconcileBy = null;
  next.recordRetryable = false;
  next.recordReconcileExpired = false;
  next.recordWalletDisconnected = false;
  next.recordLastError = String(error || 'Wallet rejected the checkpoint record');
  next.updatedAt = iso(at);
  return next;
}

export function applyRecordHorizonResult(row, {
  hash,
  outcome,
  successful,
  ledger = null,
  idempotencyKey,
  now = Date.now(),
  error,
} = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);

  if (idempotencyKey && next.recordIdempotencyKey && idempotencyKey !== next.recordIdempotencyKey) {
    return next;
  }

  let resolved = outcome;
  if (!resolved) {
    if (successful === true) resolved = 'success';
    else if (successful === false) resolved = 'failed';
  }

  if (next.recordStatus === CHECKPOINT_STATES.CONFIRMED || next.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }

  if (resolved === 'success') {
    if (next.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING && next.recordStatus !== CHECKPOINT_STATES.READY) {
      return next;
    }
    const confirmedHash = normalizeTxHash(hash);
    const normalizedLedger = ledger === null || ledger === undefined ? null : Number(ledger);
    next.recordStatus = CHECKPOINT_STATES.CONFIRMED;
    next.recordSubmitState = 'confirmed';
    next.recordHash = next.recordHash || confirmedHash;
    next.recordConfirmedHash = confirmedHash;
    if (!next.recordAttemptedHashes.includes(confirmedHash)) {
      next.recordAttemptedHashes = [...next.recordAttemptedHashes, confirmedHash];
    }
    next.recordLedger = Number.isFinite(normalizedLedger) && normalizedLedger >= 0
      ? Math.trunc(normalizedLedger)
      : (next.recordLedger ?? null);
    next.recordFinalized = true;
    next.recordRetryable = false;
    next.recordReconcileExpired = false;
    next.recordReconcileBy = null;
    next.recordLastHorizonStatus = 'success';
    next.recordLastError = null;
    next.recordConfirmedAt = iso(at);
    next.updatedAt = iso(at);
    return next;
  }

  if (resolved === 'failed') {
    if (next.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) return next;
    next.recordStatus = CHECKPOINT_STATES.FAILED_TERMINAL;
    next.recordSubmitState = 'failed';
    next.recordFinalized = true;
    next.recordRetryable = false;
    next.recordReconcileExpired = false;
    next.recordReconcileBy = null;
    next.recordLastHorizonStatus = 'failed';
    next.recordLastError = 'Checkpoint record transaction failed on-chain';
    next.recordFailedAt = iso(at);
    next.updatedAt = iso(at);
    return next;
  }

  if (resolved === 'not_found' || resolved === 'error' || resolved === 'pending') {
    if (next.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) return next;
    next.recordLastHorizonStatus = resolved;
    next.recordPollCount += 1;
    if (error) next.recordLastError = String(error);
    if (next.recordReconcileBy != null && at >= next.recordReconcileBy) {
      next.recordReconcileExpired = true;
      next.recordRetryable = true;
    }
    next.updatedAt = iso(at);
    return next;
  }

  return next;
}

export function markRecordFailedTerminal(row, { reason = '', now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (next.recordStatus === CHECKPOINT_STATES.CONFIRMED || next.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
    return next;
  }
  next.recordStatus = CHECKPOINT_STATES.FAILED_TERMINAL;
  next.recordSubmitState = 'failed';
  next.recordFinalized = true;
  next.recordRetryable = false;
  next.recordReconcileExpired = false;
  next.recordReconcileBy = null;
  next.recordLastError = String(reason || 'Checkpoint record failed');
  next.recordFailedAt = iso(at);
  next.updatedAt = iso(at);
  return next;
}

export function canRetryRecord(row, now = Date.now()) {
  if (!row || row.status !== CHECKPOINT_STATES.CONFIRMED) return false;
  const at = epochMs(now);
  if (row.recordStatus == null || row.recordStatus === CHECKPOINT_STATES.READY) return true;
  if (row.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) return false;
  const expired = row.recordReconcileExpired === true ||
    (row.recordReconcileBy != null && at >= row.recordReconcileBy);
  if (!row.recordHash) return expired;
  return expired && row.recordLastHorizonStatus === 'not_found';
}

export function applyRecordRetry(row, { now = Date.now() } = {}) {
  const next = cloneRow(row);
  const at = epochMs(now);
  if (!canRetryRecord(next, at)) {
    const err = new Error(`Record phase is not retryable in state ${next.recordStatus}`);
    err.code = 'NOT_RETRYABLE';
    throw err;
  }
  if (next.recordHash && !next.recordAttemptedHashes.includes(next.recordHash)) {
    next.recordAttemptedHashes = [...next.recordAttemptedHashes, next.recordHash];
  }
  next.recordStatus = CHECKPOINT_STATES.READY;
  next.recordSubmitState = null;
  next.recordHash = null;
  next.recordReconcileBy = null;
  next.recordRetryable = false;
  next.recordReconcileExpired = false;
  next.recordWalletDisconnected = false;
  next.recordLastHorizonStatus = null;
  next.recordPollCount = 0;
  next.recordRetryCount += 1;
  next.updatedAt = iso(at);
  return next;
}

// ── Receipts, explorer links, error classification ──────────────────────────

/**
 * Match an offer/checkpoint receipt to an outbox row by idempotency key.
 * Hash inequality is reported (`hashMatches: false`) but does NOT reject the
 * receipt: a retry may replace the transaction hash while the idempotency key
 * and nullifier remain identical.
 */
export function matchReceipt(row, receipt) {
  if (!row || typeof row !== 'object') {
    return { matched: false, reason: 'missing-row', hashMatches: false };
  }
  if (!receipt || typeof receipt !== 'object') {
    return { matched: false, reason: 'missing-receipt', hashMatches: false, };
  }
  if (!receipt.idempotencyKey) {
    return { matched: false, reason: 'missing-idempotency-key', hashMatches: false };
  }
  if (!row.idempotencyKey) {
    return { matched: false, reason: 'row-missing-idempotency-key', hashMatches: false };
  }
  if (receipt.idempotencyKey !== row.idempotencyKey) {
    return { matched: false, reason: 'idempotency-key-mismatch', hashMatches: false };
  }
  if (receipt.dispatchUuid && row.dispatchUuid && receipt.dispatchUuid !== row.dispatchUuid) {
    return { matched: false, reason: 'dispatch-mismatch', hashMatches: false };
  }
  if (receipt.nullifier != null) {
    let receiptNullifier;
    try {
      receiptNullifier = normalizeNullifier(receipt.nullifier);
    } catch {
      return { matched: false, reason: 'invalid-nullifier', hashMatches: false };
    }
    if (receiptNullifier !== row.nullifier) {
      return { matched: false, reason: 'nullifier-mismatch', hashMatches: false };
    }
  }

  const receiptHash = typeof receipt.hash === 'string' ? receipt.hash.toLowerCase() : null;
  const knownHashes = new Set(
    [row.hash, row.confirmedHash, ...(row.attemptedHashes || [])]
      .filter(Boolean)
      .map(h => String(h).toLowerCase()),
  );
  const hashMatches = !!receiptHash && knownHashes.has(receiptHash);
  return {
    matched: true,
    hashMatches,
    reason: hashMatches ? null : 'hash-replaced',
  };
}

/**
 * Stellar Expert link policy: a link is only valid after finality with a
 * confirmed hash and ledger. Pending rows get null (render a skeleton instead).
 */
export function buildExpertLink({ hash, confirmed = false, ledger = null } = {}, { network = DEFAULT_HASH_CHAIN_ID } = {}) {
  if (!confirmed) return null;
  if (ledger === null || ledger === undefined) return null;
  const ledgerNumber = Number(ledger);
  if (!Number.isFinite(ledgerNumber) || ledgerNumber < 0) return null;
  if (!isValidTxHash(hash)) return null;
  const segment = network === 'mainnet' || network === 'public' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/tx/${hash.trim().toLowerCase()}`;
}

export function expertLink(row, options = {}) {
  return buildExpertLink(
    {
      hash: row?.confirmedHash,
      confirmed: row?.status === CHECKPOINT_STATES.CONFIRMED,
      ledger: row?.ledger,
    },
    options,
  );
}

export function recordExpertLink(row, options = {}) {
  return buildExpertLink(
    {
      hash: row?.recordConfirmedHash,
      confirmed: row?.recordStatus === CHECKPOINT_STATES.CONFIRMED,
      ledger: row?.recordLedger,
    },
    options,
  );
}

export function explorerLinkState(row) {
  if (row?.status === CHECKPOINT_STATES.CONFIRMED && row?.confirmedHash && row?.ledger != null) return 'ready';
  if (row?.status === CHECKPOINT_STATES.FAILED_TERMINAL) return 'unavailable';
  return 'pending';
}

const WALLET_DISCONNECT_CODES = new Set([
  'DISCONNECTED',
  'WALLET_DISCONNECTED',
  'SESSION_EXPIRED',
  'NOT_CONNECTED',
  'WALLET_CLOSED',
]);
const WALLET_REJECT_CODES = new Set([
  'USER_REJECTED',
  'REJECTED',
  'CANCELLED',
  'CANCELED',
  'ACTION_REJECTED',
]);
const DISCONNECT_PATTERNS = [
  /disconnect/i,
  /not connected/i,
  /no (?:active |connected )?wallet/i,
  /wallet (?:session )?(?:closed|expired|unavailable|lost)/i,
  /session (?:expired|closed|ended)/i,
  /extension (?:unavailable|locked|closed)/i,
  /connection (?:closed|lost)/i,
];
const REJECT_PATTERNS = [
  /user (?:rejected|denied|declined|cancell?ed)/i,
  /rejected by (?:the )?user/i,
  /(?:request|signature|signing|transaction) (?:was )?(?:cancell?ed|rejected|denied|declined)/i,
  /action (?:cancell?ed|rejected|denied)/i,
];

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const parts = [err.name, err.code, err.message, err.rawMessage, err.error];
  return parts.filter(v => v !== undefined && v !== null).map(String).join(' ');
}

/**
 * Classify a wallet/submission error:
 *   'contract'     — deterministic contract/RPC simulation rejection
 *   'disconnected' — wallet-kit disconnect / expired session (never a failure)
 *   'rejected'     — user explicitly declined signing (safe to re-offer)
 *   'unknown'      — ambiguous network/timeout error (stays pending)
 */
export function classifyWalletError(err) {
  if (err && typeof err === 'object' && err.contractCode != null) return 'contract';
  const text = errorText(err);
  if (/Contract,\s*#\d+/i.test(text)) return 'contract';

  const code = String((err && typeof err === 'object' && (err.code || err.name)) || '').toUpperCase();
  if (WALLET_DISCONNECT_CODES.has(code)) return 'disconnected';
  if (WALLET_REJECT_CODES.has(code)) return 'rejected';

  if (DISCONNECT_PATTERNS.some(re => re.test(text))) return 'disconnected';
  if (REJECT_PATTERNS.some(re => re.test(text))) return 'rejected';
  return 'unknown';
}

export function isWalletDisconnectError(err) {
  return classifyWalletError(err) === 'disconnected';
}

// ── Outbox dedupe / merge ────────────────────────────────────────────────────

const STATUS_RANK = {
  [CHECKPOINT_STATES.FAILED_TERMINAL]: 1,
  [CHECKPOINT_STATES.PROVING]: 2,
  [CHECKPOINT_STATES.READY]: 3,
  [CHECKPOINT_STATES.SUBMITTED_PENDING]: 4,
  [CHECKPOINT_STATES.CONFIRMED]: 5,
};

const RECORD_STATUS_RANK = {
  [CHECKPOINT_STATES.FAILED_TERMINAL]: 1,
  [CHECKPOINT_STATES.READY]: 2,
  [CHECKPOINT_STATES.SUBMITTED_PENDING]: 3,
  [CHECKPOINT_STATES.CONFIRMED]: 4,
};

function minIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a <= b ? a : b;
}

function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a >= b ? a : b;
}

function mergeNullifiers(a, b) {
  const set = new Set([...(a.duplicateNullifiers || []), ...(b.duplicateNullifiers || [])]);
  if (a.nullifier) set.add(a.nullifier);
  if (b.nullifier) set.add(b.nullifier);
  return [...set];
}

function mergeRows(a, b) {
  const bStatusRank = STATUS_RANK[b.status] || 0;
  const aStatusRank = STATUS_RANK[a.status] || 0;
  const bWinsStatus = bStatusRank > aStatusRank ||
    (bStatusRank === aStatusRank && String(b.updatedAt || '') >= String(a.updatedAt || ''));
  const primary = bWinsStatus ? b : a;
  const secondary = bWinsStatus ? a : b;

  const merged = {
    ...secondary,
    ...primary,
    duplicateNullifiers: mergeNullifiers(a, b),
    duplicateRows: (a.duplicateRows || 1) + (b.duplicateRows || 1),
    createdAt: minIso(a.createdAt, b.createdAt),
    updatedAt: maxIso(a.updatedAt, b.updatedAt),
  };

  // Preserve confirmation identity from whichever row actually confirmed.
  if (!merged.confirmedHash) {
    merged.confirmedHash = a.confirmedHash || b.confirmedHash || null;
  }
  if (merged.ledger == null) merged.ledger = a.ledger ?? b.ledger ?? null;
  if (!merged.hash) merged.hash = a.hash || b.hash || null;
  if (!merged.confirmedAt) merged.confirmedAt = a.confirmedAt || b.confirmedAt || null;
  merged.attemptedHashes = [...new Set([...(a.attemptedHashes || []), ...(b.attemptedHashes || [])])];
  merged.attempts = Math.max(a.attempts || 0, b.attempts || 0);
  merged.pollCount = Math.max(a.pollCount || 0, b.pollCount || 0);
  merged.retryCount = Math.max(a.retryCount || 0, b.retryCount || 0);

  // Record phase merge.
  const bRecordRank = RECORD_STATUS_RANK[b.recordStatus] || 0;
  const aRecordRank = RECORD_STATUS_RANK[a.recordStatus] || 0;
  const bWinsRecord = bRecordRank > aRecordRank ||
    (bRecordRank === aRecordRank && String(b.updatedAt || '') >= String(a.updatedAt || ''));
  const recordPrimary = bWinsRecord ? b : a;
  merged.recordStatus = recordPrimary.recordStatus ?? a.recordStatus ?? b.recordStatus ?? null;
  merged.recordHash = a.recordHash || b.recordHash || null;
  merged.recordConfirmedHash = a.recordConfirmedHash || b.recordConfirmedHash || null;
  merged.recordLedger = a.recordLedger ?? b.recordLedger ?? null;
  merged.recordAttemptedHashes = [...new Set([...(a.recordAttemptedHashes || []), ...(b.recordAttemptedHashes || [])])];
  merged.recordAttempts = Math.max(a.recordAttempts || 0, b.recordAttempts || 0);
  merged.recordRetryCount = Math.max(a.recordRetryCount || 0, b.recordRetryCount || 0);

  // Conflicting hashes meaning both rows independently confirmed.
  const hashes = new Set(
    [a.confirmedHash, b.confirmedHash].filter(Boolean).map(h => String(h).toLowerCase()),
  );
  if (a.status === CHECKPOINT_STATES.CONFIRMED && b.status === CHECKPOINT_STATES.CONFIRMED && hashes.size > 1) {
    merged.duplicateConfirmed = true;
  }
  merged.hasNullifierConflict = merged.duplicateNullifiers.length > 1;
  return merged;
}

/**
 * Collapse possibly-duplicated outbox rows so one dispatch UUID has exactly
 * one canonical row. Rows are grouped by dispatch UUID first, then by
 * idempotency key; conflicting nullifiers and double confirmations are flagged
 * on the merged row for telemetry instead of silently summing.
 */
export function dedupeOutboxRows(rows = []) {
  if (!Array.isArray(rows)) return [];
  const groups = new Map();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const groupKey = row.dispatchUuid
      ? `dispatch:${row.dispatchUuid}`
      : row.idempotencyKey
        ? `key:${row.idempotencyKey}`
        : row.id
          ? `id:${row.id}`
          : null;
    if (!groupKey) continue;

    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        ...row,
        duplicateNullifiers: row.nullifier ? [row.nullifier] : [],
        duplicateRows: 1,
        duplicateConfirmed: false,
        hasNullifierConflict: false,
      });
      continue;
    }
    groups.set(groupKey, mergeRows(existing, row));
  }

  return [...groups.values()];
}

export function describeSubmissionStatus(row) {
  if (!row) return 'idle';
  switch (row.status) {
    case CHECKPOINT_STATES.PROVING:
      return 'proving';
    case CHECKPOINT_STATES.READY:
      return row.lastError ? 'ready-to-retry' : 'ready';
    case CHECKPOINT_STATES.SUBMITTED_PENDING:
      return row.reconcileExpired ? 'pending-confirmation' : 'confirming';
    case CHECKPOINT_STATES.CONFIRMED:
      return row.recordStatus === CHECKPOINT_STATES.CONFIRMED ? 'checkpoint-recorded' : 'confirmed';
    case CHECKPOINT_STATES.FAILED_TERMINAL:
      return 'failed';
    default:
      return 'unknown';
  }
}

/**
 * Build the React proof-patch payload from a row. Only finalized hashes are
 * exposed as `txHash` / `recordTxHash` so explorer links cannot be constructed
 * optimistically from a pre-consensus hash.
 */
export function proofPatchFromRow(row) {
  if (!row) return {};
  const confirmed = row.status === CHECKPOINT_STATES.CONFIRMED;
  const recordConfirmed = row.recordStatus === CHECKPOINT_STATES.CONFIRMED;
  const patch = {
    dispatchUuid: row.dispatchUuid,
    idempotencyKey: row.idempotencyKey,
    submissionStatus: row.status,
    txConfirmed: confirmed && row.ledger != null,
    txLedger: row.ledger ?? null,
    submittedHash: row.hash ?? null,
    retryable: row.retryable === true,
    walletDisconnected: row.walletDisconnected === true,
    submissionError: row.lastError || null,
    recordStatus: row.recordStatus ?? null,
    recordTxConfirmed: recordConfirmed && row.recordLedger != null,
    recordTxLedger: row.recordLedger ?? null,
    recordRetryable: row.recordRetryable === true,
    recordWalletDisconnected: row.recordWalletDisconnected === true,
    recordError: row.recordLastError || null,
  };
  // Only confirmed hashes are allowed into link-bearing fields.
  if (confirmed && row.confirmedHash && row.ledger != null) {
    patch.txHash = row.confirmedHash;
  }
  if (recordConfirmed && row.recordConfirmedHash && row.recordLedger != null) {
    patch.recordTxHash = row.recordConfirmedHash;
  }
  return patch;
}
