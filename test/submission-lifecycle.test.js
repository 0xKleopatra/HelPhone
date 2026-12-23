import { describe, it, expect } from 'vitest'
import {
  BN254_FIELD_PRIME,
  CHECKPOINT_STATES,
  MAX_SUBMIT_ATTEMPTS,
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
  buildExpertLink,
  canReplay,
  canRetry,
  canRetryRecord,
  classifyWalletError,
  createOutboxRow,
  createProvingRow,
  createReadyRow,
  dedupeOutboxRows,
  deriveIdempotencyKey,
  deriveRecordIdempotencyKey,
  describeSubmissionStatus,
  expertLink,
  explorerLinkState,
  isTerminal,
  isWalletDisconnectError,
  markFailedTerminal,
  markRecordFailedTerminal,
  matchReceipt,
  newDispatchUuid,
  normalizeDispatchUuid,
  normalizeNullifier,
  proofPatchFromRow,
  recordExpertLink,
  shouldReconcile,
  withSubmissionIdentity,
} from '../src/lib/submissionLifecycle.js'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const UUID = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const NULLIFIER = '123456789012345678901234567890'
const T0 = 1_700_000_000_000

function readyRow(overrides = {}) {
  return createReadyRow({
    dispatchUuid: UUID,
    nullifier: NULLIFIER,
    now: T0,
    scope: 'Private responder',
    campaignId: 'camp-1',
    action: 'private_responder_proof',
    address: 'GABCD',
    ...overrides,
  })
}

function pendingRow(overrides = {}) {
  return beginSubmit(readyRow(overrides), { now: T0 + 1000, reconcileWindowMs: 10_000 })
}

function acceptedRow(overrides = {}) {
  return applySubmitAccepted(pendingRow(overrides), { hash: HASH_A, now: T0 + 2000, reconcileWindowMs: 10_000 })
}

function confirmedRow(overrides = {}) {
  return applyHorizonResult(acceptedRow(overrides), {
    hash: HASH_A,
    outcome: 'success',
    ledger: 4242,
    now: T0 + 3000,
  })
}

// ── Identity & idempotency key ─────────────────────────────────────────────

describe('normalizeNullifier', () => {
  it('keeps decimal strings canonical', () => {
    expect(normalizeNullifier('  00123 ')).toBe('123')
  })
  it('accepts bigints', () => {
    expect(normalizeNullifier(42n)).toBe('42')
  })
  it('accepts safe integers', () => {
    expect(normalizeNullifier(7)).toBe('7')
  })
  it('maps 0x hex strings to the same decimal field element', () => {
    expect(normalizeNullifier('0x2a')).toBe('42')
  })
  it('maps big-endian bytes to decimal', () => {
    expect(normalizeNullifier(new Uint8Array([0, 0, 42]))).toBe('42')
  })
  it('reduces values modulo the BN254 field prime (matches contract reduce_mod_bn254)', () => {
    expect(normalizeNullifier(BN254_FIELD_PRIME + 5n)).toBe('5')
  })
  it('rejects empty / null / negative / garbage values', () => {
    for (const bad of ['', '   ', null, undefined, -1n, -(2), 'zzz', new Uint8Array(0)]) {
      expect(() => normalizeNullifier(bad)).toThrow()
    }
  })
  it('is byte-array equivalent to hex for 32-byte inputs', () => {
    const bytes = new Uint8Array(32)
    bytes[31] = 0x2a
    expect(normalizeNullifier(bytes)).toBe(normalizeNullifier('0x' + '00'.repeat(31) + '2a'))
  })
})

describe('normalizeDispatchUuid & newDispatchUuid', () => {
  it('accepts UUIDs and trims whitespace', () => {
    expect(normalizeDispatchUuid(`  ${UUID}  `)).toBe(UUID)
  })
  it('rejects empty, non-string and malformed values', () => {
    for (const bad of ['', '   ', null, 123, 'has space', 'x'.repeat(200), 'abc\n']) {
      expect(() => normalizeDispatchUuid(bad)).toThrow()
    }
  })
  it('newDispatchUuid generates distinct UUID-shaped identifiers', () => {
    const a = newDispatchUuid()
    const b = newDispatchUuid()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  })
})

describe('deriveIdempotencyKey', () => {
  it('is deterministic for the same dispatch UUID and nullifier', () => {
    const k1 = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER })
    const k2 = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: `0x${BigInt(NULLIFIER).toString(16)}` })
    expect(k1).toBe(k2)
    expect(k1).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when the nullifier changes (fresh-nullifier duplicate gets a different key)', () => {
    const k1 = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: '1' })
    const k2 = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: '2' })
    expect(k1).not.toBe(k2)
  })

  it('changes when the dispatch UUID changes even with the same nullifier', () => {
    const k1 = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: '1' })
    const k2 = deriveIdempotencyKey({ dispatchUuid: UUID_2, nullifier: '1' })
    expect(k1).not.toBe(k2)
    expect(k1).not.toBe(k2)
  })

  it('record-phase key is distinct from the primary key but equally deterministic', () => {
    const primary = deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER })
    const record = deriveRecordIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER })
    expect(record).not.toBe(primary)
    expect(record).toBe(deriveRecordIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER }))
  })

  it('rejects missing inputs', () => {
    expect(() => deriveIdempotencyKey({ dispatchUuid: UUID })).toThrow()
    expect(() => deriveIdempotencyKey({ nullifier: '1' })).toThrow()
  })
})

describe('withSubmissionIdentity', () => {
  it('attaches dispatch UUID, canonical nullifier and both keys without mutating the proof', () => {
    const proof = { proof: new Uint8Array([1, 2, 3]), nullifier: NULLIFIER }
    const out = withSubmissionIdentity(proof, { dispatchUuid: UUID })
    expect(proof.idempotencyKey).toBeUndefined()
    expect(out.dispatchUuid).toBe(UUID)
    expect(out.nullifier).toBe(NULLIFIER)
    expect(out.idempotencyKey).toBe(deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER }))
    expect(out.recordIdempotencyKey).toBe(deriveRecordIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER }))
    expect(out.proof).toBe(proof.proof)
  })

  it('rejects malformed proof output', () => {
    expect(() => withSubmissionIdentity(null, { dispatchUuid: UUID })).toThrow()
    expect(() => withSubmissionIdentity({ nullifier: '' }, { dispatchUuid: UUID })).toThrow()
  })
})

// ── Row creation & proving phase ───────────────────────────────────────────

describe('createProvingRow / applyProofReady', () => {
  it('creates a proving row with schema metadata and null idempotency key', () => {
    const row = createProvingRow({ dispatchUuid: UUID, scope: 'Private responder', now: T0 })
    expect(row.status).toBe(CHECKPOINT_STATES.PROVING)
    expect(row.dispatchUuid).toBe(UUID)
    expect(row.idempotencyKey).toBeNull()
    expect(row.nullifier).toBeNull()
    expect(row.createdAt).toBe(new Date(T0).toISOString())
    expect(row.attempts).toBe(0)
  })

  it('applyProofReady derives both keys and moves to ready-to-submit', () => {
    const row = applyProofReady(createProvingRow({ dispatchUuid: UUID, now: T0 }), {
      nullifier: NULLIFIER,
      now: T0 + 500,
    })
    expect(row.status).toBe(CHECKPOINT_STATES.READY)
    expect(row.nullifier).toBe(NULLIFIER)
    expect(row.idempotencyKey).toBe(deriveIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER }))
    expect(row.recordIdempotencyKey).toBe(deriveRecordIdempotencyKey({ dispatchUuid: UUID, nullifier: NULLIFIER }))
    expect(row.updatedAt).toBe(new Date(T0 + 500).toISOString())
  })

  it('rejects a different nullifier once one is assigned', () => {
    const row = readyRow()
    let err
    try {
      applyProofReady(row, { nullifier: '999', now: T0 + 5000 })
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe('NULLIFIER_CONFLICT')
    expect(err?.existingNullifier).toBe(NULLIFIER)
  })

  it('recomputes idempotently for the same nullifier while ready', () => {
    const row = readyRow()
    const again = applyProofReady(row, { nullifier: NULLIFIER, now: T0 + 5000 })
    expect(again.idempotencyKey).toBe(row.idempotencyKey)
    expect(again.status).toBe(CHECKPOINT_STATES.READY)
  })

  it('refuses to attach proof output to an already submitted row', () => {
    expect(() => applyProofReady(pendingRow(), { nullifier: NULLIFIER })).toThrow(/Cannot attach proof/)
  })

  it('createOutboxRow convenience produces a ready row with keys', () => {
    const row = createOutboxRow({ dispatchUuid: UUID, nullifier: NULLIFIER, now: T0 })
    expect(row.status).toBe(CHECKPOINT_STATES.READY)
    expect(row.idempotencyKey).toBeTruthy()
  })
})

// ── Primary lifecycle ──────────────────────────────────────────────────────

describe('beginSubmit', () => {
  it('moves ready-to-submit to submitted-pending with a bounded reconcile window', () => {
    const row = pendingRow()
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.submitState).toBe('in-flight')
    expect(row.reconcileBy).toBe(T0 + 1000 + 10_000)
    expect(row.submittedAt).toBe(new Date(T0 + 1000).toISOString())
  })

  it('is idempotent while already pending (does not reset the window)', () => {
    const row = pendingRow()
    const again = beginSubmit(row, { now: T0 + 9000 })
    expect(again.reconcileBy).toBe(row.reconcileBy)
    expect(again).toEqual(row)
  })

  it('rejects starting from proving/terminal states', () => {
    expect(() => beginSubmit(createProvingRow({ dispatchUuid: UUID, now: T0 }))).toThrow(/Cannot start submission/)
    expect(() => beginSubmit(confirmedRow())).toThrow(/Cannot start submission/)
  })

  it('uses a 10-minute default reconcile window', () => {
    const row = beginSubmit(readyRow(), { now: T0 })
    expect(row.reconcileBy).toBe(T0 + RECONCILE_WINDOW_MS)
    expect(RECONCILE_WINDOW_MS).toBe(10 * 60 * 1000)
  })
})

describe('applySubmitAccepted', () => {
  it('records the first hash, attempt count, and extends the reconcile window', () => {
    const row = acceptedRow()
    expect(row.hash).toBe(HASH_A)
    expect(row.submitState).toBe('accepted')
    expect(row.attempts).toBe(1)
    expect(row.attemptedHashes).toEqual([HASH_A])
    expect(row.reconcileBy).toBe(T0 + 2000 + 10_000)
  })

  it('is idempotent for the same hash', () => {
    const row = acceptedRow()
    expect(applySubmitAccepted(row, { hash: HASH_A, now: T0 + 5000 })).toEqual(row)
  })

  it('rejects a different hash for the same dispatch with DUPLICATE_SUBMISSION', () => {
    const row = acceptedRow()
    let err
    try {
      applySubmitAccepted(row, { hash: HASH_B, now: T0 + 5000 })
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe('DUPLICATE_SUBMISSION')
    expect(err?.existingHash).toBe(HASH_A)
    expect(err?.incomingHash).toBe(HASH_B)
  })

  it('validates hash format and state', () => {
    expect(() => applySubmitAccepted(pendingRow(), { hash: 'not-a-hash' })).toThrow(/Invalid Stellar transaction hash/)
    expect(() => applySubmitAccepted(readyRow(), { hash: HASH_A })).toThrow(/Cannot accept submission/)
  })
})

describe('wallet disconnect semantics', () => {
  it('never marks a pending row failed', () => {
    const row = applyWalletDisconnected(pendingRow(), { error: 'wallet-kit: disconnected', now: T0 + 3000 })
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.walletDisconnected).toBe(true)
    expect(row.lastError).toContain('disconnected')
    expect(isTerminal(row)).toBe(false)
  })

  it('does not move a ready row to failed either', () => {
    const row = applyWalletDisconnected(readyRow(), { error: 'Wallet disconnected', now: T0 + 3000 })
    expect(row.status).toBe(CHECKPOINT_STATES.READY)
    expect(row.walletDisconnected).toBe(true)
  })

  it('leaves terminal rows untouched', () => {
    const confirmed = confirmedRow()
    expect(applyWalletDisconnected(confirmed, { error: 'disconnect' })).toEqual(confirmed)
    const failed = markFailedTerminal(pendingRow(), { reason: 'boom' })
    expect(applyWalletDisconnected(failed, { error: 'disconnect' })).toEqual(failed)
  })

  it('applySubmitUnknown keeps ambiguous timeouts pending without flagging wallet disconnect', () => {
    const row = applySubmitUnknown(pendingRow(), { error: 'network timeout', now: T0 + 4000 })
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.walletDisconnected).toBe(false)
    expect(row.lastError).toBe('network timeout')
  })
})

describe('applySubmitRejected', () => {
  it('returns a pre-signature rejection to ready-to-submit without burning the nullifier', () => {
    const row = applySubmitRejected(pendingRow(), { error: 'User rejected', now: T0 + 1500 })
    expect(row.status).toBe(CHECKPOINT_STATES.READY)
    expect(row.nullifier).toBe(NULLIFIER)
    expect(row.idempotencyKey).toBe(readyRow().idempotencyKey)
    expect(row.lastError).toBe('User rejected')
    expect(row.reconcileBy).toBeNull()
    expect(row.attempts).toBe(0)
  })

  it('cannot reject an accepted transaction (hash present)', () => {
    expect(() => applySubmitRejected(acceptedRow(), { error: 'rejected' })).toThrow(/already accepted/)
  })
})

// ── Horizon reconciliation ─────────────────────────────────────────────────

describe('applyHorizonResult', () => {
  it('confirms on success with confirmed hash + ledger and preserves the original hash', () => {
    const row = applyHorizonResult(pendingRow(), {
      hash: HASH_B,
      outcome: 'success',
      ledger: 99,
      now: T0 + 4000,
    })
    expect(row.status).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(row.confirmedHash).toBe(HASH_B)
    expect(row.ledger).toBe(99)
    expect(row.finalized).toBe(true)
    expect(row.lastHorizonStatus).toBe('success')
    expect(row.reconcileBy).toBeNull()
    expect(row.confirmedAt).toBe(new Date(T0 + 4000).toISOString())
  })

  it('supports Horizon-style { successful } input', () => {
    const ok = applyHorizonResult(pendingRow(), { hash: HASH_A, successful: true, ledger: 5 })
    expect(ok.status).toBe(CHECKPOINT_STATES.CONFIRMED)
    const bad = applyHorizonResult(pendingRow(), { hash: HASH_A, successful: false, ledger: 5 })
    expect(bad.status).toBe(CHECKPOINT_STATES.FAILED_TERMINAL)
    expect(bad.failedHash).toBe(HASH_A)
  })

  it('is idempotent once confirmed', () => {
    const row = confirmedRow()
    expect(applyHorizonResult(row, { hash: HASH_B, outcome: 'success', ledger: 1 })).toEqual(row)
  })

  it('ignores a result whose idempotency key does not match the row', () => {
    const row = acceptedRow()
    const next = applyHorizonResult(row, {
      hash: HASH_A,
      outcome: 'success',
      ledger: 1,
      idempotencyKey: 'f'.repeat(64),
    })
    expect(next).toEqual(row)
    expect(next.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
  })

  it('accepts a matching idempotency key with a replaced hash', () => {
    const row = acceptedRow()
    const next = applyHorizonResult(row, {
      hash: HASH_B,
      outcome: 'success',
      ledger: 7,
      idempotencyKey: row.idempotencyKey,
    })
    expect(next.status).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(next.hash).toBe(HASH_A)
    expect(next.confirmedHash).toBe(HASH_B)
  })

  it('not_found keeps the row pending and tracks poll count', () => {
    const row = applyHorizonResult(pendingRow(), { hash: HASH_A, outcome: 'not_found', now: T0 + 3000 })
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.lastHorizonStatus).toBe('not_found')
    expect(row.pollCount).toBe(1)
    expect(row.retryable).toBe(false)
  })

  it('marks the row retryable once the bounded window expires', () => {
    const row = applyHorizonResult(acceptedRow(), {
      hash: HASH_A,
      outcome: 'not_found',
      now: T0 + 999_999,
    })
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.reconcileExpired).toBe(true)
    expect(row.retryable).toBe(true)
    expect(canRetry(row, T0 + 999_999)).toBe(true)
  })

  it('on-chain failed is terminal and not retryable', () => {
    const row = applyHorizonResult(acceptedRow(), { hash: HASH_A, outcome: 'failed', ledger: 3, now: T0 + 5000 })
    expect(row.status).toBe(CHECKPOINT_STATES.FAILED_TERMINAL)
    expect(row.failedHash).toBe(HASH_A)
    expect(row.failedAt).toBe(new Date(T0 + 5000).toISOString())
    expect(canRetry(row, T0 + 999_999)).toBe(false)
    expect(canReplay(row, T0 + 999_999)).toBe(false)
  })

  it('rejects an invalid hash for success', () => {
    expect(() => applyHorizonResult(pendingRow(), { hash: 'abc', outcome: 'success', ledger: 1 })).toThrow(/Invalid Stellar/)
  })

  it('ignores results for proving/ready rows except success on ready-with-key', () => {
    const proving = createProvingRow({ dispatchUuid: UUID, now: T0 })
    expect(applyHorizonResult(proving, { hash: HASH_A, outcome: 'success', ledger: 1 })).toEqual(proving)
    const ready = readyRow()
    const confirmed = applyHorizonResult(ready, { hash: HASH_A, outcome: 'success', ledger: 1, now: T0 + 10 })
    expect(confirmed.status).toBe(CHECKPOINT_STATES.CONFIRMED)
  })
})

// ── Retry / replay predicates ──────────────────────────────────────────────

describe('canRetry / canReplay / applyRetryRequested', () => {
  it('ready rows are retryable and replayable', () => {
    const row = readyRow()
    expect(canRetry(row, T0)).toBe(true)
    expect(canReplay(row, T0)).toBe(true)
  })

  it('pending rows with a known hash are not retryable until expired AND Horizon not_found', () => {
    const row = acceptedRow()
    expect(canRetry(row, T0 + 2500)).toBe(false)
    const expiredButPresent = { ...row, reconcileExpired: true, lastHorizonStatus: 'success' }
    expect(canRetry(expiredButPresent, T0 + 999_999)).toBe(false)
    const expiredNotFound = applyHorizonResult(row, { hash: HASH_A, outcome: 'not_found', now: T0 + 999_999 })
    expect(canRetry(expiredNotFound, T0 + 999_999)).toBe(true)
  })

  it('ambiguous pending rows (no hash) become retryable only after the window expires', () => {
    const row = pendingRow()
    expect(canRetry(row, T0 + 2000)).toBe(false)
    expect(canRetry(row, T0 + 1000 + 10_000)).toBe(true)
  })

  it('confirmed and failed rows are never retryable or replayable', () => {
    expect(canRetry(confirmedRow(), T0 + 1e12)).toBe(false)
    expect(canReplay(confirmedRow(), T0 + 1e12)).toBe(false)
    const failed = markFailedTerminal(pendingRow(), { reason: 'simulation reverted' })
    expect(canRetry(failed, T0 + 1e12)).toBe(false)
    expect(canReplay(failed, T0 + 1e12)).toBe(false)
  })

  it('applyRetryRequested preserves nullifier and idempotency key, moves to ready, bumps retryCount', () => {
    const original = readyRow()
    const expired = applyHorizonResult(acceptedRow(), { hash: HASH_A, outcome: 'not_found', now: T0 + 999_999 })
    const retried = applyRetryRequested(expired, { now: T0 + 1_000_000 })
    expect(retried.status).toBe(CHECKPOINT_STATES.READY)
    expect(retried.nullifier).toBe(original.nullifier)
    expect(retried.idempotencyKey).toBe(original.idempotencyKey)
    expect(retried.retryCount).toBe(1)
    expect(retried.hash).toBeNull()
    expect(retried.attemptedHashes).toContain(HASH_A)
  })

  it('applyRetryRequested throws NOT_RETRYABLE for live pending or confirmed rows', () => {
    for (const row of [acceptedRow(), confirmedRow()]) {
      let err
      try {
        applyRetryRequested(row, { now: T0 + 3000 })
      } catch (e) {
        err = e
      }
      expect(err?.code).toBe('NOT_RETRYABLE')
    }
  })

  it('markFailedTerminal is idempotent and records reason', () => {
    const failed = markFailedTerminal(readyRow(), { reason: 'InvalidPublicInputs', now: T0 + 1 })
    expect(failed.status).toBe(CHECKPOINT_STATES.FAILED_TERMINAL)
    expect(failed.lastError).toBe('InvalidPublicInputs')
    expect(markFailedTerminal(failed, { reason: 'other' })).toEqual(failed)
  })

  it('MAX_SUBMIT_ATTEMPTS and shouldReconcile helpers expose expected shapes', () => {
    expect(MAX_SUBMIT_ATTEMPTS).toBeGreaterThan(1)
    expect(shouldReconcile(pendingRow())).toBe(true)
    expect(shouldReconcile(confirmedRow())).toBe(false)
  })
})

// ── Record phase ───────────────────────────────────────────────────────────

describe('record phase lifecycle', () => {
  it('beginRecord requires a confirmed primary dispatch', () => {
    expect(() => beginRecord(acceptedRow())).toThrow(/confirmed primary/)
  })

  it('beginRecord moves to submitted-pending record with its own window', () => {
    const row = beginRecord(confirmedRow(), { now: T0 + 5000, reconcileWindowMs: 20_000 })
    expect(row.recordStatus).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.recordSubmitState).toBe('in-flight')
    expect(row.recordReconcileBy).toBe(T0 + 25_000)
  })

  it('accepted + horizon success confirms the record with a ledger', () => {
    const started = beginRecord(confirmedRow(), { now: T0 + 5000, reconcileWindowMs: 10_000 })
    const accepted = applyRecordAccepted(started, { hash: HASH_C, now: T0 + 6000, reconcileWindowMs: 10_000 })
    expect(accepted.recordHash).toBe(HASH_C)
    expect(accepted.recordAttempts).toBe(1)
    const confirmed = applyRecordHorizonResult(accepted, {
      hash: HASH_C,
      outcome: 'success',
      ledger: 77,
      now: T0 + 7000,
    })
    expect(confirmed.recordStatus).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(confirmed.recordConfirmedHash).toBe(HASH_C)
    expect(confirmed.recordLedger).toBe(77)
    expect(confirmed.recordFinalized).toBe(true)
  })

  it('duplicate record hash rejection mirrors primary phase', () => {
    const accepted = applyRecordAccepted(beginRecord(confirmedRow(), { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 })
    expect(() => applyRecordAccepted(accepted, { hash: HASH_B, now: T0 + 7000 })).toThrow(/Duplicate record/)
  })

  it('wallet disconnect keeps record phase submitted-pending, never failed', () => {
    const started = beginRecord(confirmedRow(), { now: T0 + 5000 })
    const row = applyRecordWalletDisconnected(started, { error: 'disconnected', now: T0 + 5500 })
    expect(row.recordStatus).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.recordWalletDisconnected).toBe(true)
    expect(row.recordLastError).toContain('disconnected')
  })

  it('record rejection returns to ready and can be retried without new nullifier', () => {
    const started = beginRecord(confirmedRow(), { now: T0 + 5000 })
    const rejected = applyRecordRejected(started, { error: 'User rejected', now: T0 + 5500 })
    expect(rejected.recordStatus).toBe(CHECKPOINT_STATES.READY)
    expect(canRetryRecord(rejected, T0 + 6000)).toBe(true)
    const retried = applyRecordRetry(rejected, { now: T0 + 6500 })
    expect(retried.recordStatus).toBe(CHECKPOINT_STATES.READY)
    expect(retried.recordRetryCount).toBe(1)
    expect(retried.recordIdempotencyKey).toBe(confirmedRow().recordIdempotencyKey)
  })

  it('record unknown outcome stays pending and becomes retryable after expiry/not_found', () => {
    const started = beginRecord(confirmedRow(), { now: T0 + 5000, reconcileWindowMs: 10_000 })
    const unknown = applyRecordUnknown(started, { error: 'timeout', now: T0 + 5500 })
    expect(unknown.recordStatus).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    const expired = applyRecordHorizonResult(unknown, {
      hash: null,
      outcome: 'not_found',
      now: T0 + 20_000,
    })
    expect(expired.recordRetryable).toBe(true)
    expect(canRetryRecord(expired, T0 + 20_000)).toBe(true)
  })

  it('record on-chain failure is terminal and not retried', () => {
    const accepted = applyRecordAccepted(beginRecord(confirmedRow(), { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 })
    const failed = applyRecordHorizonResult(accepted, { hash: HASH_C, outcome: 'failed', now: T0 + 7000 })
    expect(failed.recordStatus).toBe(CHECKPOINT_STATES.FAILED_TERMINAL)
    expect(canRetryRecord(failed, T0 + 1e12)).toBe(false)
  })

  it('markRecordFailedTerminal records reason and is idempotent', () => {
    const failed = markRecordFailedTerminal(confirmedRow(), { reason: 'NotAuthorized', now: T0 + 8000 })
    expect(failed.recordStatus).toBe(CHECKPOINT_STATES.FAILED_TERMINAL)
    expect(failed.recordLastError).toBe('NotAuthorized')
    expect(markRecordFailedTerminal(failed, { reason: 'x' })).toEqual(failed)
  })

  it('record retry allowed when record phase never started', () => {
    expect(canRetryRecord(confirmedRow(), T0 + 8000)).toBe(true)
    expect(canRetryRecord(acceptedRow(), T0 + 8000)).toBe(false)
  })
})

// ── Receipt matching & explorer-link policy ─────────────────────────────────

describe('matchReceipt', () => {
  const row = acceptedRow()

  it('matches by idempotency key even when the hash was replaced by a retry', () => {
    const result = matchReceipt(row, { idempotencyKey: row.idempotencyKey, hash: HASH_B })
    expect(result.matched).toBe(true)
    expect(result.hashMatches).toBe(false)
    expect(result.reason).toBe('hash-replaced')
  })

  it('reports hashMatches true for the known hash', () => {
    const result = matchReceipt(row, { idempotencyKey: row.idempotencyKey, hash: HASH_A })
    expect(result.matched).toBe(true)
    expect(result.hashMatches).toBe(true)
    expect(result.reason).toBeNull()
  })

  it('rejects a receipt with a different idempotency key even if the hash matches', () => {
    const result = matchReceipt(row, { idempotencyKey: 'f'.repeat(64), hash: HASH_A })
    expect(result.matched).toBe(false)
    expect(result.reason).toBe('idempotency-key-mismatch')
  })

  it('rejects a missing key, mismatched dispatch, mismatched nullifier', () => {
    expect(matchReceipt(row, { hash: HASH_A }).reason).toBe('missing-idempotency-key')
    expect(matchReceipt(row, { idempotencyKey: row.idempotencyKey, dispatchUuid: UUID_2 }).reason).toBe('dispatch-mismatch')
    expect(matchReceipt(row, { idempotencyKey: row.idempotencyKey, nullifier: '42' }).reason).toBe('nullifier-mismatch')
  })

  it('returns structured failures for missing inputs', () => {
    expect(matchReceipt(null, { idempotencyKey: 'x' }).reason).toBe('missing-row')
    expect(matchReceipt(row, null).reason).toBe('missing-receipt')
  })

  it('recognizes hashes from previous attempts in attemptedHashes', () => {
    const retried = {
      ...row,
      hash: null,
      attemptedHashes: [HASH_A, HASH_B],
      status: CHECKPOINT_STATES.READY,
    }
    const result = matchReceipt(retried, { idempotencyKey: row.idempotencyKey, hash: HASH_B })
    expect(result.matched).toBe(true)
    expect(result.hashMatches).toBe(true)
  })
})

describe('explorer link policy', () => {
  it('buildExpertLink returns null unless confirmed with hash and ledger', () => {
    expect(buildExpertLink({ hash: HASH_A, confirmed: false, ledger: 10 })).toBeNull()
    expect(buildExpertLink({ hash: HASH_A, confirmed: true, ledger: null })).toBeNull()
    expect(buildExpertLink({ hash: 'abc', confirmed: true, ledger: 10 })).toBeNull()
    expect(buildExpertLink({ hash: HASH_A, confirmed: true, ledger: 10 }))
      .toBe(`https://stellar.expert/explorer/testnet/tx/${HASH_A}`)
  })

  it('supports mainnet/public network URLs', () => {
    expect(buildExpertLink({ hash: HASH_A, confirmed: true, ledger: 10 }, { network: 'mainnet' }))
      .toBe(`https://stellar.expert/explorer/public/tx/${HASH_A}`)
  })

  it('expertLink is null for pending/failed rows and only set for confirmed rows with ledger', () => {
    expect(expertLink(pendingRow())).toBeNull()
    expect(expertLink(markFailedTerminal(pendingRow(), { reason: 'x' }))).toBeNull()
    const confirmed = confirmedRow()
    expect(expertLink(confirmed)).toBe(`https://stellar.expert/explorer/testnet/tx/${confirmed.confirmedHash}`)
    const noLedger = applyHorizonResult(pendingRow(), { hash: HASH_A, outcome: 'success', ledger: null })
    expect(expertLink(noLedger)).toBeNull()
  })

  it('recordExpertLink requires record confirmation and ledger', () => {
    const base = confirmedRow()
    expect(recordExpertLink(base)).toBeNull()
    const accepted = applyRecordAccepted(beginRecord(base, { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 })
    const confirmed = applyRecordHorizonResult(accepted, { hash: HASH_C, outcome: 'success', ledger: 88, now: T0 + 7000 })
    expect(recordExpertLink(confirmed)).toBe(`https://stellar.expert/explorer/testnet/tx/${HASH_C}`)
  })

  it('explorerLinkState reports pending/ready/unavailable', () => {
    expect(explorerLinkState(pendingRow())).toBe('pending')
    expect(explorerLinkState(markFailedTerminal(pendingRow(), { reason: 'x' }))).toBe('unavailable')
    expect(explorerLinkState(confirmedRow())).toBe('ready')
    expect(explorerLinkState(applyHorizonResult(pendingRow(), { hash: HASH_A, outcome: 'success', ledger: null }))).toBe('pending')
  })
})

// ── Error classification ───────────────────────────────────────────────────

describe('classifyWalletError / isWalletDisconnectError', () => {
  it('classifies disconnect messages and codes as disconnected', () => {
    for (const err of [
      new Error('wallet-kit: disconnected'),
      { message: 'Wallet session expired' },
      { code: 'DISCONNECTED' },
      { code: 'SESSION_EXPIRED' },
      'not connected',
    ]) {
      expect(classifyWalletError(err)).toBe('disconnected')
      expect(isWalletDisconnectError(err)).toBe(true)
    }
  })

  it('classifies explicit user rejections as rejected (not disconnected)', () => {
    for (const err of [
      new Error('User rejected the request'),
      { message: 'Transaction cancelled by user' },
      { code: 'USER_REJECTED' },
      new Error('request was declined'),
    ]) {
      expect(classifyWalletError(err)).toBe('rejected')
      expect(isWalletDisconnectError(err)).toBe(false)
    }
  })

  it('classifies contract errors by contractCode or raw message', () => {
    expect(classifyWalletError({ contractCode: 3, message: 'boom' })).toBe('contract')
    expect(classifyWalletError(new Error('HostError: Error(Contract, #7)'))).toBe('contract')
  })

  it('classifies unknown/network errors as unknown (never terminal failure)', () => {
    for (const err of [new Error('fetch failed'), new Error('timeout'), null, undefined, {}]) {
      expect(classifyWalletError(err)).toBe('unknown')
      expect(isWalletDisconnectError(err)).toBe(false)
    }
  })
})

// ── Row dedupe / merge ─────────────────────────────────────────────────────

describe('dedupeOutboxRows', () => {
  it('collapses rows sharing a dispatch UUID into one canonical row', () => {
    const first = acceptedRow()
    const second = { ...pendingRow(), hash: HASH_B, idempotencyKey: first.idempotencyKey }
    const rows = dedupeOutboxRows([first, second])
    expect(rows).toHaveLength(1)
    expect(rows[0].dispatchUuid).toBe(UUID)
    expect(rows[0].status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(rows[0].duplicateRows).toBe(2)
  })

  it('prefers the confirmed row and flags duplicate nullifier conflict from fresh-nullifier duplicates', () => {
    const confirmed = confirmedRow()
    const divergent = createOutboxRow({ dispatchUuid: UUID, nullifier: '999999999', now: T0 + 5000 })
    const dup = { ...divergent, status: CHECKPOINT_STATES.CONFIRMED, confirmedHash: HASH_B, ledger: 9 }
    const rows = dedupeOutboxRows([confirmed, dup])
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(rows[0].hasNullifierConflict).toBe(true)
    expect(rows[0].duplicateNullifiers.sort()).toEqual([NULLIFIER, '999999999'].sort())
    expect(rows[0].duplicateConfirmed).toBe(true)
  })

  it('keeps distinct dispatch UUIDs as separate rows', () => {
    const a = readyRow({ dispatchUuid: UUID, nullifier: '1' })
    const b = readyRow({ dispatchUuid: UUID_2, nullifier: '1' })
    const rows = dedupeOutboxRows([a, b])
    expect(rows).toHaveLength(2)
  })

  it('preserves the earliest createdAt and latest updatedAt on merge', () => {
    const a = { ...readyRow(), createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:01.000Z' }
    const b = { ...readyRow(), createdAt: '2025-01-02T00:00:00.000Z', updatedAt: '2025-01-02T00:00:01.000Z' }
    const [merged] = dedupeOutboxRows([b, a])
    expect(merged.createdAt).toBe('2025-01-01T00:00:00.000Z')
    expect(merged.updatedAt).toBe('2025-01-02T00:00:01.000Z')
  })

  it('ignores null/primitive entries', () => {
    expect(dedupeOutboxRows([null, undefined, 'x', 42])).toEqual([])
    expect(dedupeOutboxRows(null)).toEqual([])
  })

  it('merges record-phase progress when a later replica has confirmed the record', () => {
    const base = confirmedRow()
    const accepted = applyRecordAccepted(beginRecord(base, { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 })
    const recorded = applyRecordHorizonResult(accepted, { hash: HASH_C, outcome: 'success', ledger: 88, now: T0 + 7000 })
    const [merged] = dedupeOutboxRows([base, recorded])
    expect(merged.recordStatus).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(merged.recordConfirmedHash).toBe(HASH_C)
    expect(merged.recordLedger).toBe(88)
  })
})

describe('describeSubmissionStatus / proofPatchFromRow', () => {
  it('describes each lifecycle state', () => {
    expect(describeSubmissionStatus(null)).toBe('idle')
    expect(describeSubmissionStatus(createProvingRow({ dispatchUuid: UUID }))).toBe('proving')
    expect(describeSubmissionStatus(readyRow())).toBe('ready')
    expect(describeSubmissionStatus(pendingRow())).toBe('confirming')
    expect(describeSubmissionStatus(acceptedRow())).toBe('confirming')
    expect(describeSubmissionStatus(confirmedRow())).toBe('confirmed')
    const recorded = applyRecordHorizonResult(
      applyRecordAccepted(beginRecord(confirmedRow(), { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 }),
      { hash: HASH_C, outcome: 'success', ledger: 1, now: T0 + 7000 },
    )
    expect(describeSubmissionStatus(recorded)).toBe('checkpoint-recorded')
    expect(describeSubmissionStatus(markFailedTerminal(readyRow(), { reason: 'x' }))).toBe('failed')
  })

  it('proofPatchFromRow never exposes an unconfirmed hash in txHash', () => {
    const pending = proofPatchFromRow(acceptedRow())
    expect(pending.txHash).toBeUndefined()
    expect(pending.txConfirmed).toBe(false)
    expect(pending.submittedHash).toBe(HASH_A)
    expect(pending.submissionStatus).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
  })

  it('proofPatchFromRow exposes txHash only after finality with ledger', () => {
    const confirmed = proofPatchFromRow(confirmedRow())
    expect(confirmed.txHash).toBe(HASH_A)
    expect(confirmed.txConfirmed).toBe(true)
    expect(confirmed.txLedger).toBe(4242)
    const noLedger = applyHorizonResult(pendingRow(), { hash: HASH_A, outcome: 'success', ledger: null })
    expect(proofPatchFromRow(noLedger).txHash).toBeUndefined()
    expect(proofPatchFromRow(noLedger).txConfirmed).toBe(false)
  })

  it('proofPatchFromRow exposes record hashes only after record finality', () => {
    const accepted = applyRecordAccepted(beginRecord(confirmedRow(), { now: T0 + 5000 }), { hash: HASH_C, now: T0 + 6000 })
    expect(proofPatchFromRow(accepted).recordTxHash).toBeUndefined()
    const confirmed = applyRecordHorizonResult(accepted, { hash: HASH_C, outcome: 'success', ledger: 12, now: T0 + 7000 })
    const patch = proofPatchFromRow(confirmed)
    expect(patch.recordTxHash).toBe(HASH_C)
    expect(patch.recordTxConfirmed).toBe(true)
    expect(patch.recordTxLedger).toBe(12)
  })
})
