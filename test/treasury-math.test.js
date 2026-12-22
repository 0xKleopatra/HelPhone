// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { formatStroopsFloor, protocolFee, splitByWeight, teachingSlice } from '../src/lib/treasuryMath'
import vectors from './fixtures/treasury-math-vectors.json'

// Fixed-seed generator so a failure reproduces.
let seed = 1100
const next = (limit) => (seed = (seed * 48271) % 2147483647) % limit

describe('treasury arithmetic', () => {
  it('matches the shared fee vectors', () => {
    for (const { gross, bps, fee } of vectors.fee) {
      expect(protocolFee(BigInt(gross), bps)).toBe(BigInt(fee))
    }
  })

  it('matches the shared split vectors', () => {
    for (const { pool, weights, shares, dust } of vectors.split) {
      const result = splitByWeight(BigInt(pool), weights)
      expect(result.shares.map(String)).toEqual(shares)
      expect(String(result.dust)).toBe(dust)
    }
  })

  it('conserves the total for any pool and weights', () => {
    for (let run = 0; run < 500; run += 1) {
      const pool = BigInt(next(1_000_000_000))
      const weights = Array.from({ length: 1 + next(6) }, () => 1 + next(1000))
      const { shares, dust } = splitByWeight(pool, weights)
      expect(shares.reduce((a, b) => a + b, dust)).toBe(pool)
      expect(dust >= 0n && dust < BigInt(weights.length)).toBe(true)

      const { teaching, grants } = teachingSlice(pool, 100, next(101))
      expect(teaching + grants).toBe(pool)
    }
  })

  it('never displays more than the balance', () => {
    expect(formatStroopsFloor(9_999_999)).toBe('0.99')
    expect(formatStroopsFloor(500_000_000)).toBe('50.00')
    expect(formatStroopsFloor(12_345_678, 4)).toBe('1.2345')
    expect(formatStroopsFloor(123_456_789_012_345_678n, 7)).toBe('12345678901.2345678')
    expect(formatStroopsFloor(Infinity)).toBe('∞')
  })

  it('rejects out-of-range input', () => {
    expect(() => protocolFee(-1n, 100)).toThrow(RangeError)
    expect(() => protocolFee(1n, 10_001)).toThrow(RangeError)
    expect(() => splitByWeight(1n, [0])).toThrow(RangeError)
    expect(() => teachingSlice(1n, 100, 101)).toThrow(RangeError)
  })
})
