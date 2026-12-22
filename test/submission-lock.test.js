import { describe, expect, it } from 'vitest'
import { __resetMemoryLocks, withSubmissionLock } from '../src/lib/submissionLock.js'

describe('submission lock', () => {
  it('serializes concurrent callers sharing a dispatch key', async () => {
    __resetMemoryLocks()
    let active = 0
    let maxActive = 0
    const task = async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 15))
      active -= 1
      return 'done'
    }
    const results = await Promise.all([
      withSubmissionLock('dispatch:test', task),
      withSubmissionLock('dispatch:test', task),
    ])
    expect(maxActive).toBe(1)
    expect(results.map(result => result.value)).toEqual(['done', 'done'])
  })

  it('uses Web Locks when available and honors ifAvailable', async () => {
    const requests = []
    const locks = {
      request: async (name, options, callback) => {
        requests.push({ name, options })
        return callback({ name })
      },
    }
    const result = await withSubmissionLock('dispatch:web', async () => 42, { locks, ifAvailable: true })
    expect(result).toEqual({ acquired: true, value: 42 })
    expect(requests[0].options.ifAvailable).toBe(true)
  })
})