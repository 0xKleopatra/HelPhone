import { describe, it, expect } from 'vitest'
import { sha256Hex } from '../src/lib/sha256.js'

describe('sha256Hex', () => {
  it('matches the empty-string vector', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  it('matches the "abc" vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('matches the 448-bit / 56-byte block boundary vector', () => {
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))
      .toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
  })

  it('matches the 896-bit / 112-byte multi-block vector', () => {
    expect(sha256Hex('abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu'))
      .toBe('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1')
  })

  it('hashes the million-"a" vector', () => {
    expect(sha256Hex('a'.repeat(1_000_000)))
      .toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0')
  })

  it('produces identical output for string and UTF-8 bytes', () => {
    const text = 'HelPhone — proof ✓'
    const bytes = new TextEncoder().encode(text)
    expect(sha256Hex(bytes)).toBe(sha256Hex(text))
  })

  it('handles ArrayBuffer and Uint8Array views', () => {
    const bytes = new TextEncoder().encode('abc')
    const padded = new Uint8Array([0, ...bytes, 0])
    const view = padded.subarray(1, 4)
    expect(sha256Hex(bytes.buffer)).toBe(sha256Hex('abc'))
    expect(sha256Hex(view)).toBe(sha256Hex('abc'))
  })

  it('always returns 64 lowercase hex chars', () => {
    for (const input of ['', 'x', 'hello world', '0'.repeat(200)]) {
      expect(sha256Hex(input)).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('differs for inputs differing by a single character (avalanche)', () => {
    expect(sha256Hex('dispatch-a')).not.toBe(sha256Hex('dispatch-b'))
  })
})
