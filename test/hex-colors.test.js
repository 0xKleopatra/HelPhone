// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { findHex, readAllowlist, scan, violations } from '../scripts/check-hex-colors.mjs'

const entry = { max: 1, expires: '2027-06-30', reason: 'test' }

describe('raw hex colour ratchet', () => {
  it('src/ has no unlisted hex colours', () => {
    expect(violations(scan(), readAllowlist())).toEqual([])
  })

  it('finds colours but not comments, entities or fragments', () => {
    expect(findHex("color: '#FF7A6B', border: '1px solid #fff'")).toEqual(['#FF7A6B', '#fff'])
    expect(findHex('// see #770\n/* #899 */\n&#160; href="/page#abc"')).toEqual([])
  })

  it('reports new, excess, expired and stale entries', () => {
    expect(violations({ 'src/a.js': 1 }, {}, '2026-01-01')).toHaveLength(1)
    expect(violations({ 'src/a.js': 2 }, { 'src/a.js': entry }, '2026-01-01')).toHaveLength(1)
    expect(violations({ 'src/a.js': 1 }, { 'src/a.js': entry }, '2027-07-01')).toHaveLength(1)
    expect(violations({}, { 'src/a.js': entry }, '2026-01-01')).toHaveLength(1)
    expect(violations({ 'src/a.js': 1 }, { 'src/a.js': entry }, '2026-01-01')).toEqual([])
  })
})
