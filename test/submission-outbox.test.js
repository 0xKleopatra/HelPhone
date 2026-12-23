import { describe, expect, it } from 'vitest'
import {
  OUTBOX_STORAGE_KEY,
  OUTBOX_QUARANTINE_KEY,
  createMemoryStorage,
  createOutboxStore,
} from '../src/lib/outbox.js'
import { CHECKPOINT_STATES, createOutboxRow } from '../src/lib/submissionLifecycle.js'

const UUID = '0b191f36-a883-4a33-913f-5ae6e43cf43a'
const HASH = 'a'.repeat(64)

describe('checkpoint outbox', () => {
  it('persists rows across store instances and deduplicates by dispatch UUID', () => {
    const storage = createMemoryStorage()
    const first = createOutboxStore({ storage })
    const row = createOutboxRow({ dispatchUuid: UUID, nullifier: '44' })
    first.upsert(row)
    first.upsert({ ...row, status: CHECKPOINT_STATES.SUBMITTED_PENDING, hash: HASH })

    const restored = createOutboxStore({ storage }).getByDispatch(UUID)
    expect(restored.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(restored.hash).toBe(HASH)
    expect(createOutboxStore({ storage }).list()).toHaveLength(1)
  })

  it('migrates a legacy submitting row to bounded submitted-pending', () => {
    const storage = createMemoryStorage({
      [OUTBOX_STORAGE_KEY]: JSON.stringify([{
        dispatchUuid: UUID,
        status: 'submitting',
        nullifier: '19',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }]),
    })
    const result = createOutboxStore({ storage, now: () => Date.parse('2026-01-01T00:01:00.000Z') }).load()
    expect(result.migrated).toBe(true)
    expect(result.rows[0].status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(result.rows[0].reconcileBy).toBe(Date.parse('2026-01-01T00:10:00.000Z'))
    expect(result.rows[0].idempotencyKey).toBeTruthy()
  })

  it('repairs legacy false failures caused by wallet disconnect', () => {
    const storage = createMemoryStorage({
      [OUTBOX_STORAGE_KEY]: JSON.stringify([{
        dispatchUuid: UUID,
        status: 'failed',
        nullifier: '21',
        walletDisconnected: true,
        txHash: HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }]),
    })
    const row = createOutboxStore({ storage, now: () => Date.parse('2026-01-01T00:01:00.000Z') }).list()[0]
    expect(row.status).toBe(CHECKPOINT_STATES.SUBMITTED_PENDING)
    expect(row.walletDisconnected).toBe(true)
    expect(row.hash).toBe(HASH)
  })

  it('quarantines malformed data instead of dropping it', () => {
    const storage = createMemoryStorage({ [OUTBOX_STORAGE_KEY]: '{broken' })
    const store = createOutboxStore({ storage })
    expect(store.load().rows).toEqual([])
    expect(store.quarantine()[0].reason).toBe('corrupt-json')
    expect(storage.getItem(OUTBOX_QUARANTINE_KEY)).toContain('corrupt-json')
  })

  it('fails closed when persistent storage falls back to volatile memory', () => {
    const unavailableStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('quota/private mode') },
      removeItem: () => {},
    }
    const store = createOutboxStore({ storage: unavailableStorage })
    let error
    try {
      store.upsert(createOutboxRow({ dispatchUuid: UUID, nullifier: '44' }))
    } catch (caught) {
      error = caught
    }
    expect(error?.code).toBe('OUTBOX_NOT_DURABLE')
    expect(store.isDurable()).toBe(false)
  })
})