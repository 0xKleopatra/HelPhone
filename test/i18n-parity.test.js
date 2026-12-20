import { describe, expect, it } from 'vitest'
import { findParityProblems } from '../scripts/check-i18n-parity.mjs'

const locales = {
  en: { common: { title: 'Help', nested: { body: 'Body' }, count_one: '1', count_other: 'n' } },
  ar: { common: { title: 'x', count_one: 'x', count_few: 'x', count_other: 'x' } },
}
const allow = { expires: '2030-01-01', gaps: ['ar:common:nested.body'] }

describe('locale parity', () => {
  it('accepts allowlisted gaps and extra Arabic plural forms', () => {
    expect(findParityProblems(locales, allow, '2029-12-31')).toEqual([])
  })

  it('fails on a gap that is not allowlisted', () => {
    expect(findParityProblems(locales, { ...allow, gaps: [] }, '2029-01-01')).toEqual([
      'missing ar:common:nested.body',
    ])
  })

  it('fails once the allowlist expires', () => {
    expect(findParityProblems(locales, allow, '2030-01-02')).toHaveLength(1)
  })

  it('reports entries that are no longer needed', () => {
    const extra = { ...allow, gaps: [...allow.gaps, 'ar:common:title'] }
    expect(findParityProblems(locales, extra, '2029-01-01')).toEqual(['stale allowlist entry ar:common:title'])
  })
})
