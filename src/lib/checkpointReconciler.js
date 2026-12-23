// Checkpoint reconciler — orchestrates the pure lifecycle, outbox, locks and
// Horizon finality into an exactly-once submission pipeline.
//
// Key invariants:
//   * Every operation on a dispatch runs under one exclusive lock
//     (`helphone:submission:dispatch:<uuid>`), shared by the live tab and any
//     replay path. Inside the lock the row is reloaded from storage, so a
//     second caller that waited on the lock sees the first caller's result and
//     dedupes instead of resubmitting.
//   * A wallet disconnect never moves a row to failed-terminal. The row stays
//     submitted-pending and is reconciled against Horizon within the bounded
//     window; after the window expires it becomes retryable with the SAME
//     nullifier and idempotency key.
//   * Horizon success with a ledger is the only path that confirms a row;
//     explorer links are derived from the confirmed hash, never the
//     pre-consensus hash.
//   * Receipts are matched by idempotency key (not hash equality), so a retry
//     that replaced the transaction hash still reconciles to the same row.

import {
  CHECKPOINT_STATES,
  RECONCILE_WINDOW_MS,
  applyHorizonResult,
  applyProofReady,
  applyRecordAccepted,
  applyRecordHorizonResult,
  applyRecordRejected,
  applyRecordRetry,
  applyRecordUnknown,
  applyRecordWalletDisconnected,
  applyRetryRequested,
  applySubmitAccepted,
  applySubmitRejected,
  applySubmitUnknown,
  applyWalletDisconnected,
  beginRecord,
  beginSubmit,
  canRetry,
  canRetryRecord,
  classifyWalletError,
  createProvingRow,
  expertLink,
  markFailedTerminal,
  markRecordFailedTerminal,
  matchReceipt,
  normalizeDispatchUuid,
  normalizeNullifier,
  recordExpertLink,
} from './submissionLifecycle.js';
import { createOutboxStore } from './outbox.js';
import { withSubmissionLock } from './submissionLock.js';
import {
  HORIZON_FINALITY_TIMEOUT_MS,
  HORIZON_POLL_INTERVAL_MS,
  fetchHorizonTransaction,
  isFinalizedResult,
  isValidTxHash,
  waitForHorizonFinality,
} from './finality.js';

function errorMessage(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value.message || String(value);
}

function observationFromHorizon(result) {
  if (result?.status === 'success') {
    if (result.ledger === null || result.ledger === undefined) {
      return {
        outcome: 'pending',
        hash: result.hash,
        error: 'Horizon transaction is not final without a ledger sequence',
      };
    }
    return {
      outcome: 'success',
      hash: result.hash,
      ledger: result.ledger ?? null,
    };
  }
  if (result?.status === 'failed') {
    if (result.ledger === null || result.ledger === undefined) {
      return {
        outcome: 'pending',
        hash: result.hash,
        error: 'Horizon transaction is not final without a ledger sequence',
      };
    }
    return { outcome: 'failed', hash: result.hash, ledger: result.ledger ?? null };
  }
  if (result?.status === 'not_found') {
    return { outcome: 'not_found', hash: result.hash, error: 'Transaction not found on Horizon' };
  }
  return {
    outcome: 'pending',
    hash: result?.hash,
    error: result?.error || (result?.timedOut ? 'Horizon confirmation pending' : undefined),
  };
}

/**
 * @param {object} config
 * @param {ReturnType<typeof createOutboxStore>} config.store
 * @param {(hash: string) => Promise<object>} [config.fetchTransaction]
 * @param {object} [config.fetchHorizonOptions] Forwarded to fetchHorizonTransaction
 * @param {() => number} [config.now]
 * @param {number} [config.reconcileWindowMs]
 * @param {object} [config.lockOptions] Forwarded to withSubmissionLock
 * @param {object} [config.pollOptions] Forwarded to waitForHorizonFinality
 * @param {(event: object) => void} [config.onEvent]
 */
export function createCheckpointReconciler({
  store = createOutboxStore(),
  fetchTransaction,
  fetchHorizonOptions = {},
  now = () => Date.now(),
  reconcileWindowMs = RECONCILE_WINDOW_MS,
  lockOptions = {},
  pollOptions = {},
  onEvent,
} = {}) {
  if (!store) throw new Error('Outbox store is required');

  const listeners = new Set();
  const events = [];

  function emit(type, detail = {}) {
    const event = { type, at: new Date(now()).toISOString(), ...detail };
    events.push(event);
    if (events.length > 500) events.shift();
    if (typeof onEvent === 'function') {
      try {
        onEvent(event);
      } catch {
        // telemetry listeners must never break submission
      }
    }
  }

  function notify(row) {
    for (const listener of listeners) {
      try {
        listener(row);
      } catch {
        // UI subscribers must never break reconciliation
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function persist(row) {
    const saved = store.upsert(row);
    notify(saved);
    return saved;
  }

  const safeFetch = async (hash) => {
    try {
      if (typeof fetchTransaction === 'function') {
        const result = await fetchTransaction(hash);
        return result && typeof result === 'object' ? result : { status: 'error', hash };
      }
      if (typeof globalThis.fetch !== 'function') {
        return { status: 'error', hash, error: 'fetch unavailable' };
      }
      return await fetchHorizonTransaction(hash, {
        fetchImpl: fetchHorizonOptions.fetchImpl || globalThis.fetch,
        horizonUrl: fetchHorizonOptions.horizonUrl,
        timeoutMs: fetchHorizonOptions.requestTimeoutMs,
      });
    } catch (err) {
      return { status: 'error', hash, error: errorMessage(err) || 'Horizon fetch failed' };
    }
  };

  function runLocked(key, task, options = {}) {
    return withSubmissionLock(key, task, { ...lockOptions, ...options });
  }

  function dispatchLockKey(dispatchUuid) {
    return `dispatch:${dispatchUuid}`;
  }

  function normalizeSubmitResult(result) {
    if (typeof result === 'string') return { hash: result, ledger: null };
    if (!result || typeof result !== 'object') {
      const err = new Error('Submit function returned no transaction hash');
      err.code = 'INVALID_SUBMIT_RESULT';
      throw err;
    }
    return {
      hash: result.hash,
      ledger: result.ledger ?? null,
      meta: result,
    };
  }

  // ── begin / proof ready ──────────────────────────────────────────────────

  async function begin({ dispatchUuid, scope = '', campaignId = '', action = '', address = '', retryContext = null } = {}) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      const existing = store.getByDispatch(uuid);
      if (existing) return existing;
      const row = createProvingRow({ dispatchUuid: uuid, scope, campaignId, action, address, retryContext, now: now() });
      const saved = persist(row);
      emit('dispatch-begun', { dispatchUuid: uuid });
      return saved;
    });
    if (!locked.acquired) return store.getByDispatch(uuid);
    return locked.value;
  }

  async function proofReady(dispatchUuid, { nullifier } = {}) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      let row = store.getByDispatch(uuid);
      if (!row) {
        row = createProvingRow({ dispatchUuid: uuid, now: now() });
      }
      if (row.status === CHECKPOINT_STATES.SUBMITTED_PENDING || row.status === CHECKPOINT_STATES.CONFIRMED || row.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
        let incoming = null;
        try { incoming = normalizeNullifier(nullifier); } catch { /* handled below */ }
        if (incoming && row.nullifier === incoming) return row;
        // Re-proving an already-submitted dispatch with a new nullifier is a
        // double-dispatch attempt and must be rejected.
        const err = new Error('Dispatch already submitted with a different nullifier');
        err.code = 'NULLIFIER_CONFLICT';
        throw err;
      }
      const next = applyProofReady(row, { nullifier, now: now() });
      const saved = persist(next);
      emit('proof-ready', { dispatchUuid: uuid, idempotencyKey: saved.idempotencyKey });
      return saved;
    });
    if (!locked.acquired) return store.getByDispatch(uuid);
    return locked.value;
  }

  // ── primary phase ────────────────────────────────────────────────────────

  async function finishPrimaryAcceptedLocked(row, normalized) {
    const next = applySubmitAccepted(row, {
      hash: normalized.hash,
      now: now(),
      reconcileWindowMs,
    });
    const accepted = persist(next);
    emit('submitted-pending', { dispatchUuid: accepted.dispatchUuid, hash: accepted.hash, phase: 'primary' });

    // RPC submission/ledger data is not enough to expose a Stellar Expert
    // link. Horizon must independently return the confirmed hash + ledger.
    const polled = await pollPrimaryOnceLocked(accepted);
    return { row: polled, result: normalized.meta ?? normalized, deduped: false, reconciled: polled.status === CHECKPOINT_STATES.CONFIRMED };
  }

  async function pollPrimaryOnceLocked(row) {
    if (row.status !== CHECKPOINT_STATES.SUBMITTED_PENDING || !row.hash) return row;
    const result = await safeFetch(row.hash);
    if (result?.status === 'not_found' && !isFinalizedResult(result)) {
      // A brand-new submission may not be indexed yet; do not treat one 404
      // as retryable until the reconcile window actually expires.
      return row;
    }
    const next = applyHorizonResult(row, {
      ...observationFromHorizon(result),
      idempotencyKey: row.idempotencyKey,
      now: now(),
    });
    const saved = persist(next);
    if (saved.status === CHECKPOINT_STATES.CONFIRMED) {
      emit('confirmed', { dispatchUuid: saved.dispatchUuid, hash: saved.confirmedHash, ledger: saved.ledger, phase: 'primary' });
    } else if (saved.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
      emit('failed-terminal', { dispatchUuid: saved.dispatchUuid, phase: 'primary', error: saved.lastError });
    }
    return saved;
  }

  function handlePrimaryErrorLocked(row, err) {
    const kind = classifyWalletError(err);
    const message = errorMessage(err);
    emit('submit-error', { dispatchUuid: row.dispatchUuid, kind, error: message, phase: 'primary' });

    let next;
    if (kind === 'disconnected') {
      next = applyWalletDisconnected(row, { error: message, now: now() });
    } else if (kind === 'rejected') {
      next = applySubmitRejected(row, { error: message, now: now() });
    } else if (kind === 'contract') {
      next = markFailedTerminal(row, { reason: message, now: now() });
    } else {
      // Ambiguous network / timeout: keep submitted-pending, reconcile later.
      next = applySubmitUnknown(row, { error: message, now: now() });
    }
    const saved = persist(next);
    if (saved.status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
      emit('submitted-pending', { dispatchUuid: saved.dispatchUuid, phase: 'primary', kind });
    }
    if (saved.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
      emit('failed-terminal', { dispatchUuid: saved.dispatchUuid, phase: 'primary', error: saved.lastError });
    }
    return saved;
  }

  async function runPrimaryLocked(row, submitFn) {
    // Called only from READY.
    let next = beginSubmit(row, { now: now(), reconcileWindowMs });
    next = persist(next);
    emit('submit-started', { dispatchUuid: next.dispatchUuid, phase: 'primary', attempt: next.attempts + 1 });

    let result;
    try {
      result = await submitFn(next);
    } catch (err) {
      const saved = handlePrimaryErrorLocked(next, err);
      return { row: saved, result: null, error: err, deduped: false, reconciled: false };
    }

    let normalized;
    try {
      normalized = normalizeSubmitResult(result);
    } catch (err) {
      const saved = handlePrimaryErrorLocked(next, err);
      return { row: saved, result: null, error: err, deduped: false, reconciled: false };
    }
    return finishPrimaryAcceptedLocked(next, normalized);
  }

  async function submitPrimary(dispatchUuid, submitFn) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    if (typeof submitFn !== 'function') throw new Error('Submit function is required');

    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      const row = store.getByDispatch(uuid);
      if (!row) throw new Error(`No outbox row for dispatch ${uuid}`);

      if (row.status === CHECKPOINT_STATES.CONFIRMED || row.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
        emit('deduped-terminal', { dispatchUuid: uuid, status: row.status });
        return { row, result: null, deduped: true, reconciled: false };
      }
      if (row.status === CHECKPOINT_STATES.PROVING) {
        return { row, result: null, deduped: true, reconciled: false, reason: 'proving' };
      }
      if (row.status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        // Never resubmit while pending: reconcile the existing hash instead.
        const reconciled = await reconcilePrimaryLocked(row);
        emit('deduped-pending', { dispatchUuid: uuid });
        return { row: reconciled, result: null, deduped: true, reconciled: true };
      }
      return runPrimaryLocked(row, submitFn);
    });

    if (!locked.acquired) {
      const row = store.getByDispatch(uuid);
      emit('deduped-locked', { dispatchUuid: uuid });
      return { row, result: null, deduped: true, reconciled: false, locked: false };
    }
    return locked.value;
  }

  async function reconcilePrimaryLocked(row, { timeoutMs } = {}) {
    if (row.status !== CHECKPOINT_STATES.SUBMITTED_PENDING) return row;

    if (!row.hash) {
      // Ambiguous: the wallet may have signed before disconnect, so there is
      // no hash to query. The bounded window decides when a retry is allowed.
      const at = now();
      if (row.reconcileBy != null && at >= row.reconcileBy && !row.reconcileExpired) {
        const next = applyHorizonResult(row, {
          hash: row.hash,
          outcome: 'not_found',
          now: at,
          error: 'Submission outcome unknown; reconcile window expired',
        });
        const saved = persist(next);
        emit('reconcile-expired', { dispatchUuid: saved.dispatchUuid, phase: 'primary', retryable: saved.retryable });
        return saved;
      }
      return row;
    }

    const result = await waitForHorizonFinality(row.hash, {
      fetchTransaction: safeFetch,
      now,
      intervalMs: pollOptions.intervalMs ?? HORIZON_POLL_INTERVAL_MS,
      timeoutMs: timeoutMs ?? pollOptions.timeoutMs ?? HORIZON_FINALITY_TIMEOUT_MS,
      maxPolls: pollOptions.maxPolls,
      sleep: pollOptions.sleep,
    });

    const next = applyHorizonResult(row, {
      ...observationFromHorizon(result),
      idempotencyKey: row.idempotencyKey,
      now: now(),
    });
    const saved = persist(next);

    if (saved.status === CHECKPOINT_STATES.CONFIRMED) {
      emit('confirmed', { dispatchUuid: saved.dispatchUuid, hash: saved.confirmedHash, ledger: saved.ledger, phase: 'primary' });
    } else if (saved.status === CHECKPOINT_STATES.FAILED_TERMINAL) {
      emit('failed-terminal', { dispatchUuid: saved.dispatchUuid, phase: 'primary', error: saved.lastError });
    } else if (saved.retryable) {
      emit('reconcile-expired', { dispatchUuid: saved.dispatchUuid, phase: 'primary', retryable: true });
    }
    return saved;
  }

  // ── record phase ─────────────────────────────────────────────────────────

  async function finishRecordAcceptedLocked(row, normalized) {
    const next = applyRecordAccepted(row, {
      hash: normalized.hash,
      now: now(),
      reconcileWindowMs,
    });
    const accepted = persist(next);
    emit('submitted-pending', { dispatchUuid: accepted.dispatchUuid, hash: accepted.recordHash, phase: 'record' });
    const polled = await pollRecordOnceLocked(accepted);
    return { row: polled, result: normalized.meta ?? normalized, deduped: false, reconciled: polled.recordStatus === CHECKPOINT_STATES.CONFIRMED };
  }

  async function pollRecordOnceLocked(row) {
    if (row.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING || !row.recordHash) return row;
    const result = await safeFetch(row.recordHash);
    if (result?.status === 'not_found' && !isFinalizedResult(result)) return row;
    const next = applyRecordHorizonResult(row, {
      ...observationFromHorizon(result),
      idempotencyKey: row.recordIdempotencyKey,
      now: now(),
    });
    const saved = persist(next);
    if (saved.recordStatus === CHECKPOINT_STATES.CONFIRMED) {
      emit('confirmed', { dispatchUuid: saved.dispatchUuid, hash: saved.recordConfirmedHash, ledger: saved.recordLedger, phase: 'record' });
    } else if (saved.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
      emit('failed-terminal', { dispatchUuid: saved.dispatchUuid, phase: 'record', error: saved.recordLastError });
    }
    return saved;
  }

  function handleRecordErrorLocked(row, err) {
    const kind = classifyWalletError(err);
    const message = errorMessage(err);
    emit('record-error', { dispatchUuid: row.dispatchUuid, kind, error: message, phase: 'record' });

    let next;
    if (kind === 'disconnected') {
      next = applyRecordWalletDisconnected(row, { error: message, now: now() });
    } else if (kind === 'rejected') {
      next = applyRecordRejected(row, { error: message, now: now() });
    } else if (kind === 'contract') {
      next = markRecordFailedTerminal(row, { reason: message, now: now() });
    } else {
      next = applyRecordUnknown(row, { error: message, now: now() });
    }
    const saved = persist(next);
    if (saved.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING) {
      emit('submitted-pending', { dispatchUuid: saved.dispatchUuid, phase: 'record', kind });
    }
    return saved;
  }

  async function runRecordLocked(row, submitFn) {
    let next = beginRecord(row, { now: now(), reconcileWindowMs });
    next = persist(next);
    emit('submit-started', {
      dispatchUuid: next.dispatchUuid,
      phase: 'record',
      attempt: next.recordAttempts + 1,
      recordIdempotencyKey: next.recordIdempotencyKey,
    });

    let result;
    try {
      result = await submitFn(next);
    } catch (err) {
      const saved = handleRecordErrorLocked(next, err);
      return { row: saved, result: null, error: err, deduped: false, reconciled: false };
    }

    let normalized;
    try {
      normalized = normalizeSubmitResult(result);
    } catch (err) {
      const saved = handleRecordErrorLocked(next, err);
      return { row: saved, result: null, error: err, deduped: false, reconciled: false };
    }
    return finishRecordAcceptedLocked(next, normalized);
  }

  async function submitRecord(dispatchUuid, submitFn) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    if (typeof submitFn !== 'function') throw new Error('Record submit function is required');

    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      const row = store.getByDispatch(uuid);
      if (!row) throw new Error(`No outbox row for dispatch ${uuid}`);
      if (row.status !== CHECKPOINT_STATES.CONFIRMED) {
        const err = new Error('Primary dispatch must be confirmed before recording the checkpoint');
        err.code = 'PRIMARY_NOT_CONFIRMED';
        throw err;
      }
      if (row.recordStatus === CHECKPOINT_STATES.CONFIRMED || row.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
        emit('deduped-terminal', { dispatchUuid: uuid, status: row.recordStatus, phase: 'record' });
        return { row, result: null, deduped: true, reconciled: false };
      }
      if (row.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        const reconciled = await reconcileRecordLocked(row);
        emit('deduped-pending', { dispatchUuid: uuid, phase: 'record' });
        return { row: reconciled, result: null, deduped: true, reconciled: true };
      }
      return runRecordLocked(row, submitFn);
    });

    if (!locked.acquired) {
      const row = store.getByDispatch(uuid);
      emit('deduped-locked', { dispatchUuid: uuid, phase: 'record' });
      return { row, result: null, deduped: true, reconciled: false, locked: false };
    }
    return locked.value;
  }

  async function reconcileRecordLocked(row, { timeoutMs } = {}) {
    if (row.recordStatus !== CHECKPOINT_STATES.SUBMITTED_PENDING) return row;

    if (!row.recordHash) {
      const at = now();
      if (row.recordReconcileBy != null && at >= row.recordReconcileBy && !row.recordReconcileExpired) {
        const next = applyRecordHorizonResult(row, {
          hash: row.recordHash,
          outcome: 'not_found',
          now: at,
          error: 'Checkpoint record outcome unknown; reconcile window expired',
        });
        // applyRecordHorizonResult leaves recordStatus pending and sets
        // recordRetryable once its deadline has passed.
        const saved = persist(next);
        emit('reconcile-expired', { dispatchUuid: saved.dispatchUuid, phase: 'record', retryable: saved.recordRetryable });
        return saved;
      }
      return row;
    }

    const result = await waitForHorizonFinality(row.recordHash, {
      fetchTransaction: safeFetch,
      now,
      intervalMs: pollOptions.intervalMs ?? HORIZON_POLL_INTERVAL_MS,
      timeoutMs: timeoutMs ?? pollOptions.timeoutMs ?? HORIZON_FINALITY_TIMEOUT_MS,
      maxPolls: pollOptions.maxPolls,
      sleep: pollOptions.sleep,
    });

    const next = applyRecordHorizonResult(row, {
      ...observationFromHorizon(result),
      idempotencyKey: row.recordIdempotencyKey,
      now: now(),
    });
    const saved = persist(next);

    if (saved.recordStatus === CHECKPOINT_STATES.CONFIRMED) {
      emit('confirmed', { dispatchUuid: saved.dispatchUuid, hash: saved.recordConfirmedHash, ledger: saved.recordLedger, phase: 'record' });
    } else if (saved.recordStatus === CHECKPOINT_STATES.FAILED_TERMINAL) {
      emit('failed-terminal', { dispatchUuid: saved.dispatchUuid, phase: 'record', error: saved.recordLastError });
    } else if (saved.recordRetryable) {
      emit('reconcile-expired', { dispatchUuid: saved.dispatchUuid, phase: 'record', retryable: true });
    }
    return saved;
  }

  // ── reconciliation / retry / replay ──────────────────────────────────────

  async function reconcile(dispatchUuid, options = {}) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      let row = store.getByDispatch(uuid);
      if (!row) return null;

      if (row.status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        row = await reconcilePrimaryLocked(row, options);
      }
      if (row.status === CHECKPOINT_STATES.CONFIRMED && row.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        row = await reconcileRecordLocked(row, options);
      }
      return row;
    });
    if (!locked.acquired) {
      emit('reconcile-skipped-locked', { dispatchUuid: uuid });
      return store.getByDispatch(uuid);
    }
    return locked.value;
  }

  async function reconcileAll(options = {}) {
    const rows = store.list();
    const results = [];
    for (const row of rows) {
      const needsPrimary = row.status === CHECKPOINT_STATES.SUBMITTED_PENDING;
      const needsRecord = row.status === CHECKPOINT_STATES.CONFIRMED && row.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING;
      if (!needsPrimary && !needsRecord) continue;
      // eslint-disable-next-line no-await-in-loop
      const updated = await reconcile(row.dispatchUuid, options);
      if (updated) results.push(updated);
    }
    return results;
  }

  /**
   * Retry a pending row using the same nullifier and idempotency key.
   * `primary` retries the dispatch; `record` retries the proof-record tx.
   */
  async function retry(dispatchUuid, { primary, record } = {}) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      const row = store.getByDispatch(uuid);
      if (!row) return { row: null, retried: false, reason: 'missing-row' };

      const at = now();
      if (row.status === CHECKPOINT_STATES.SUBMITTED_PENDING && canRetry(row, at)) {
        if (typeof primary !== 'function') {
          const reconciled = await reconcilePrimaryLocked(row);
          return { row: reconciled, retried: false, reason: 'no-primary-submitter' };
        }
        const reset = applyRetryRequested(row, { now: at });
        const next = persist(reset);
        emit('retry-primary', {
          dispatchUuid: uuid,
          retryCount: next.retryCount,
          idempotencyKey: next.idempotencyKey,
          nullifier: next.nullifier,
        });
        const out = await runPrimaryLocked(next, primary);
        return { ...out, retried: true };
      }

      if (row.status === CHECKPOINT_STATES.CONFIRMED && canRetryRecord(row, at)) {
        if (typeof record !== 'function') {
          return { row, retried: false, reason: 'no-record-submitter' };
        }
        const reset = applyRecordRetry(row, { now: at });
        const next = persist(reset);
        emit('retry-record', {
          dispatchUuid: uuid,
          retryCount: next.recordRetryCount,
          recordIdempotencyKey: next.recordIdempotencyKey,
          nullifier: next.nullifier,
        });
        const out = await runRecordLocked(next, record);
        return { ...out, retried: true };
      }

      return { row, retried: false, reason: 'not-retryable' };
    });

    if (!locked.acquired) {
      emit('retry-skipped-locked', { dispatchUuid: uuid });
      return { row: store.getByDispatch(uuid), retried: false, reason: 'locked' };
    }
    return locked.value;
  }

  /**
   * Replay pass for a service-worker-like actor. Every candidate re-enters
   * `submitPrimary`/`submitRecord` under the same dispatch lock, so a row the
   * live tab already confirmed is deduped rather than resubmitted.
   */
  async function replayAll(replay, { at = now() } = {}) {
    const fns = typeof replay === 'function' ? { primary: replay, record: replay } : (replay || {});
    const rows = store.list();
    const results = [];

    for (const row of rows) {
      const primaryReplayable =
        row.status === CHECKPOINT_STATES.READY ||
        (row.status === CHECKPOINT_STATES.SUBMITTED_PENDING && canRetry(row, at));
      if (primaryReplayable) {
        if (typeof fns.primary !== 'function') continue;
        const needsReset = row.status === CHECKPOINT_STATES.SUBMITTED_PENDING && canRetry(row, at);
        // Expired ambiguous rows must pass through retry() to reset the
        // lifecycle while preserving the original nullifier and key.
        // eslint-disable-next-line no-await-in-loop
        const out = needsReset
          ? await retry(row.dispatchUuid, { primary: () => fns.primary(row) })
          : await submitPrimary(row.dispatchUuid, () => fns.primary(row));
        results.push({ phase: 'primary', dispatchUuid: row.dispatchUuid, ...out });
        continue;
      }

      const recordReplayable =
        row.status === CHECKPOINT_STATES.CONFIRMED &&
        (row.recordStatus == null || row.recordStatus === CHECKPOINT_STATES.READY ||
          (row.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING && canRetryRecord(row, at)));
      if (recordReplayable && typeof fns.record === 'function') {
        // Rows that were already retryable or rejected go through retry() to
        // reset the phase first while preserving the nullifier/key.
        const needsReset = row.recordStatus === CHECKPOINT_STATES.SUBMITTED_PENDING && canRetryRecord(row, at);
        // eslint-disable-next-line no-await-in-loop
        const out = needsReset
          ? await retry(row.dispatchUuid, { record: () => fns.record(row) })
          : await submitRecord(row.dispatchUuid, () => fns.record(row));
        results.push({ phase: 'record', dispatchUuid: row.dispatchUuid, ...out });
      }
    }
    return results;
  }

  /**
   * Apply an offer/checkpoint receipt to a row, matched strictly by
   * idempotency key. Hash inequality is reported but does not reject a receipt
   * whose key matches (a retry legitimately replaced the transaction hash).
   */
  async function applyReceipt(dispatchUuid, receipt) {
    const uuid = normalizeDispatchUuid(dispatchUuid);
    const locked = await runLocked(dispatchLockKey(uuid), async () => {
      let row = store.getByDispatch(uuid);
      if (!row) return { matched: false, reason: 'missing-row', hashMatches: false, row: null };

      const match = matchReceipt(row, receipt);
      if (!match.matched) {
        emit('receipt-rejected', { dispatchUuid: uuid, reason: match.reason });
        return { ...match, row };
      }

      const at = now();
      const receiptHash = typeof receipt?.hash === 'string' ? receipt.hash.trim().toLowerCase() : null;
      if (receiptHash && !isValidTxHash(receiptHash)) {
        emit('receipt-rejected', { dispatchUuid: uuid, reason: 'invalid-receipt-hash' });
        return { matched: false, reason: 'invalid-receipt-hash', hashMatches: false, row };
      }
      const isFailure = receipt?.outcome === 'failed' || receipt?.successful === false;
      let next = row;

      if (receiptHash && next.hash && receiptHash !== next.hash) {
        // Retry replaced the hash; preserve the old one for audit and let the
        // matched receipt win for confirmation.
        next = {
          ...next,
          supersededHashes: [...new Set([...(next.supersededHashes || []), next.hash])],
          attemptedHashes: [...new Set([...(next.attemptedHashes || []), next.hash])],
          hash: null,
        };
      }

      if (next.status === CHECKPOINT_STATES.READY && receiptHash) {
        next = beginSubmit(next, { now: at, reconcileWindowMs });
      }

      if (next.status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        if (receiptHash && !next.hash) {
          next = applySubmitAccepted(next, { hash: receiptHash, now: at, reconcileWindowMs });
        }
        // Receipt status/ledger is advisory. Confirm only via Horizon below.
      }

      next = {
        ...next,
        receipt: {
          idempotencyKey: receipt.idempotencyKey,
          hash: receiptHash || null,
          ledger: receipt.ledger ?? null,
          outcome: isFailure ? 'failed' : (receipt?.ledger != null ? 'success' : (receipt?.outcome ?? null)),
          supersededHash: receiptHash && row.hash && receiptHash !== row.hash ? row.hash : null,
          receivedAt: new Date(at).toISOString(),
        },
      };

      let saved = persist(next);
      if (receiptHash && saved.status === CHECKPOINT_STATES.SUBMITTED_PENDING) {
        saved = await pollPrimaryOnceLocked(saved);
      }
      emit('receipt-matched', {
        dispatchUuid: uuid,
        hashMatches: match.hashMatches,
        reason: match.reason,
        status: saved.status,
      });
      return { matched: true, hashMatches: match.hashMatches, reason: match.reason, row: saved };
    });

    if (!locked.acquired) {
      return { matched: false, reason: 'locked', hashMatches: false, row: store.getByDispatch(uuid) };
    }
    return locked.value;
  }

  function getRow(dispatchUuid) {
    return store.getByDispatch(dispatchUuid);
  }

  function links(dispatchUuid, options = {}) {
    const row = store.getByDispatch(dispatchUuid);
    return {
      primary: expertLink(row, options),
      record: recordExpertLink(row, options),
      primaryState: row ? expertLink(row, options) ? 'ready' : (row.status === CHECKPOINT_STATES.FAILED_TERMINAL ? 'unavailable' : 'pending') : 'idle',
      recordState: row?.recordStatus === CHECKPOINT_STATES.CONFIRMED && recordExpertLink(row, options) ? 'ready' : 'pending',
    };
  }

  return {
    store,
    begin,
    proofReady,
    submitPrimary,
    submitRecord,
    reconcile,
    reconcileAll,
    retry,
    replayAll,
    applyReceipt,
    getRow,
    links,
    subscribe,
    events: () => [...events],
    _pollPrimaryOnce: (row) => pollPrimaryOnceLocked(row),
  };
}
