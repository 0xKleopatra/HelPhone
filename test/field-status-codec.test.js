// @vitest-environment node
import { describe, expect, it } from 'vitest'
import en from '../public/locales/en/common.json'
import ar from '../public/locales/ar/common.json'
import { applyStatusCode, decodeStatusCode, STATUS_CODES, statusCode } from '../src/lib/field/statusCodes'
import { FIELD_STATUS, getFieldStatusKey } from '../src/lib/field/statusVocabulary'

const statuses = Object.values(FIELD_STATUS)

describe('field status wire codec', () => {
  it('round-trips every canonical status through a unique 2-letter code', () => {
    expect(new Set(Object.values(STATUS_CODES)).size).toBe(statuses.length)
    for (const status of statuses) {
      expect(statusCode(status)).toMatch(/^[A-Z0-9]{2}$/)
      expect(decodeStatusCode(statusCode(status)).status).toBe(status)
    }
  })

  it('keeps the codes other versions already send', () => {
    expect(['S0', 'PD', 'EN', 'AR', 'RS', 'CC', 'UN'].map((code) => decodeStatusCode(code).status)).toEqual(
      ['sos', 'pending', 'enroute', 'arrived', 'resolved', 'cancelled', 'unknown'],
    )
  })

  it('never decodes an arbitrary 2-letter code it does not own', () => {
    const known = new Set(Object.values(STATUS_CODES))
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    for (const a of letters) {
      for (const b of letters) {
        if (known.has(a + b)) continue
        expect(decodeStatusCode(a + b)).toEqual({ status: 'unknown', degraded: true })
      }
    }
  })

  it('does not downgrade a critical status on an unreadable code', () => {
    for (const bad of ['ZZ', 'UN', '', null]) {
      expect(applyStatusCode('sos', bad)).toEqual({ status: 'sos', degraded: true })
    }
    expect(applyStatusCode('sos', 'RS')).toEqual({ status: 'resolved', degraded: false })
    expect(applyStatusCode('pending', 'ZZ')).toEqual({ status: 'unknown', degraded: true })
  })

  it('has an English and Arabic label for every status', () => {
    for (const status of statuses) {
      expect(getFieldStatusKey(status)).toBe(`fieldStatus.${status}`)
      expect(en.fieldStatus[status]).toBeTruthy()
      expect(ar.fieldStatus[status]).toBeTruthy()
    }
    expect(Object.keys(ar.fieldStatus).sort()).toEqual(Object.keys(en.fieldStatus).sort())
  })
})
