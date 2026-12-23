import { beforeEach, describe, expect, it } from 'vitest'
import { createCheckpointReconciler } from '../src/lib/checkpointReconciler.js'
import { createMemoryStorage, createOutboxStore } from '../src/lib/outbox.js'
import { __resetMemoryLocks } from '../src/lib/submissionLock.js'
import { CHECKPOINT_STATES } from '../src/lib/submissionLifecycle.js'

const UUID = '4f9f2d80-7e27-4dc7-9f65-20f209b62aa4'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const START = Date.parse('2026-10-01T12:00:00.000Z')

function makeReconciler({ now = () => START, fetchTransaction = async hash => ({ status: 'success', hash, ledger: 100 }) } = {}) {
  const store = createOutboxStore({ storage: createMemoryStorage(), now })
  return createCheckpointReconciler({ store, now, fetchTransaction, pollOptions: { maxPolls: 1 } })
}

async function makeReady(reconciler, dispatchUuid = UUID) {
  await reconciler.begin({ dispatchUuid, scope: 'test' })
  return reconciler.proofReady(dispatchUuid, { nullifier: '7654' })
}

describe('checkpoint reconciler', () => {
  beforeEach(() => __resetMemoryLocks())

  it('requires Horizon finality even when Soroban RPC returned a ledger', async () => {
    const reconciler = makeReconciler({
      fetchTransaction: async hash => ({ status: 'pending', hash }),
    })
    await makeReady(reconciler)
    const result = await reconciler.submitPrimary(UUID, async () => ({ hash: HASH_A, ledger: 99 }))
    expect(result.row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(result.row.ledger).toBeNull()
    expect(reconciler.links(UUID).primary).toBeNull()
  })

  it('keeps a wallet disconnect pending, then reconciles after reload', async () => {
    const reconciler = makeReconciler({ fetchTransaction: async hash => ({ status: 'success', hash, ledger: 101 }) })
    await makeReady(reconciler)
    const result = await reconciler.submitPrimary(UUID, async () => {
      const error = new Error('Wallet disconnected')
      error.code = 'DISCONNECTED'
      throw error
    })
    expect(result.row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(result.row.walletDisconnected).toBe(true)
    expect(result.row.failedAt).toBeNull()

    const row = await reconciler.reconcile(UUID)
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
  })

  it('serializes 20 concurrent callers to exactly one submit and one confirmation', async () => {
    const reconciler = makeReconciler()
    await makeReady(reconciler)
    let submits = 0
    const calls = Array.from({ length: 20 }, () => reconciler.submitPrimary(UUID, async () => {
      submits += 1
      await new Promise(resolve => setTimeout(resolve, 2))
      return { hash: HASH_A, ledger: 5 }
    }))
    const results = await Promise.all(calls)

    expect(submits).toBe(1)
    expect(results.filter(result => result.row.status === CHECKPOINT_STATES.CONFIRMED)).toHaveLength(20)
    expect(reconciler.getRow(UUID).confirmedHash).toBe(HASH_A)
    expect(reconciler.getRow(UUID).duplicateConfirmed).not.toBe(true)
  })

  it('matches replacement-hash receipts by idempotency key and finalizes through Horizon', async () => {
    const reconciler = makeReconciler({
      fetchTransaction: async hash => hash === HASH_A
        ? { status: 'not_found', hash }
        : { status: 'success', hash, ledger: 12 },
    })
    const initial = await makeReady(reconciler)
    await reconciler.submitPrimary(UUID, async () => ({ hash: HASH_A }))
    const receipt = await reconciler.applyReceipt(UUID, {
      dispatchUuid: UUID,
      idempotencyKey: initial.idempotencyKey,
      nullifier: initial.nullifier,
      hash: HASH_B,
      ledger: 12,
      outcome: 'success',
    })

    expect(receipt.matched).toBe(true)
    expect(receipt.hashMatches).toBe(false)
    expect(receipt.row.status).toBe(CHECKPOINT_STATES.CONFIRMED)
    expect(receipt.row.confirmedHash).toBe(HASH_B)
    expect(receipt.row.supersededHashes).toContain(HASH_A)
  })

  it('allows a bounded retry with the original nullifier and idempotency key', async () => {
    let now = START
    const reconciler = makeReconciler({ now: () => now })
    const ready = await makeReady(reconciler)
    await reconciler.submitPrimary(UUID, async () => {
      throw new Error('network timeout')
    })
    now += 10 * 60 * 1000 + 1
    const pending = await reconciler.reconcile(UUID)
    expect(pending.retryable).toBe(true)

    let retryIdentity
    const retried = await reconciler.retry(UUID, {
      primary: async row => {
        retryIdentity = { nullifier: row.nullifier, key: row.idempotencyKey }
        return { hash: HASH_B }
      },
    })
    expect(retryIdentity).toEqual({ nullifier: ready.nullifier, key: ready.idempotencyKey })
    expect(retried.row.status).toBe(CHECKPOINT_STATES.CONFIRMED)
  })
})