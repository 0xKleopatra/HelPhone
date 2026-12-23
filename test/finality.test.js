import { describe, expect, it, vi } from 'vitest'
import {
  fetchHorizonTransaction,
  horizonUrlFor,
  isFinalizedResult,
  waitForHorizonFinality,
} from '../src/lib/finality.js'

const HASH = 'b'.repeat(64)

describe('Horizon finality', () => {
  it('selects the expected network endpoint', () => {
    expect(horizonUrlFor('testnet')).toBe('https://horizon-testnet.stellar.org')
    expect(horizonUrlFor('mainnet')).toBe('https://horizon.stellar.org')
  })

  it('does not regard success without a ledger as final', () => {
    expect(isFinalizedResult({ status: 'success', ledger: null })).toBe(false)
    expect(isFinalizedResult({ status: 'success', ledger: 12 })).toBe(true)
  })

  it('returns a pending result when Horizon has not assigned a ledger', async () => {
    const result = await fetchHorizonTransaction(HASH, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ hash: HASH, successful: true }),
      }),
    })
    expect(result.status).toBe('pending')
  })

  it('rejects a response for a different transaction hash', async () => {
    const result = await fetchHorizonTransaction(HASH, {
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ hash: 'c'.repeat(64), successful: true, ledger: 1 }),
      }),
    })
    expect(result.status).toBe('error')
    expect(result.error).toMatch(/different transaction hash/)
  })

  it('waits through not-found and returns only the confirmed hash + ledger', async () => {
    const responses = [
      { status: 'not_found', hash: HASH },
      { status: 'success', hash: HASH, ledger: 14 },
    ]
    const result = await waitForHorizonFinality(HASH, {
      fetchTransaction: async () => responses.shift(),
      now: () => 0,
      timeoutMs: 100,
      intervalMs: 1,
      sleep: async () => {},
    })
    expect(result.status).toBe('success')
    expect(result.ledger).toBe(14)
    expect(result.attempts).toBe(2)
    expect(result.timedOut).toBe(false)
  })
})