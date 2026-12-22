import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createUuidV7, executeDispatchMutation, getDispatchTimeline } from '../src/lib/dispatchTimeline.js'

describe('dispatch timeline spike', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('creates RFC 9562 version 7 UUIDs', () => {
    const id = createUuidV7(1_700_000_000_000)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(id.replaceAll('-', '').slice(0, 12)).toBe('018bcfe56800')
  })

  it('records sequence, mutation, and confirmed chain transaction correlation', async () => {
    const execute = vi.fn().mockResolvedValue({ hash: 'stellar-tx-hash' })

    await executeDispatchMutation({ incidentId: 42, operation: 'accept_request', execute, locks: null })
    await executeDispatchMutation({ incidentId: 42, operation: 'cancel_request', execute, locks: null })

    const timeline = getDispatchTimeline(42)
    expect(timeline.map(event => event.causalSeq)).toEqual([1, 2])
    expect(timeline.every(event => event.mutationId)).toBe(true)
    expect(timeline.every(event => event.state === 'confirmed')).toBe(true)
    expect(timeline.map(event => event.chainTxHash)).toEqual(['stellar-tx-hash', 'stellar-tx-hash'])
    expect(timeline[0].yjsClockAtIssue).toBeNull()
    expect(JSON.stringify(timeline)).not.toMatch(/latitude|longitude|contact|nickname/i)
  })

  it('serializes competing same-origin mutations when Web Locks are provided', async () => {
    let active = 0
    let maxActive = 0
    let tail = Promise.resolve()
    const locks = {
      request: async (_name, _options, callback) => {
        const previous = tail
        let release
        tail = new Promise(resolve => { release = resolve })
        await previous
        try { return await callback() } finally { release() }
      },
    }
    const execute = vi.fn(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await Promise.resolve()
      active--
      return { hash: 'hash' }
    })

    await Promise.all(Array.from({ length: 10 }, () =>
      executeDispatchMutation({ incidentId: 'incident-a', operation: 'transition', execute, locks })
    ))

    expect(maxActive).toBe(1)
    expect(getDispatchTimeline('incident-a').map(event => event.causalSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('marks a failed response uncertain rather than asserting rollback', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('connection lost'))
    await expect(executeDispatchMutation({
      incidentId: 'incident-b', operation: 'create_request', execute, locks: null,
    })).rejects.toThrow('connection lost')

    expect(getDispatchTimeline('incident-b')[0]).toMatchObject({
      state: 'uncertain',
      outcomeMayHaveCommitted: true,
    })
  })
})