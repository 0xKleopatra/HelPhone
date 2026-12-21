// @vitest-environment node
/**
 * Generic keyset paginator (#1079): randomized cursor tests.
 *
 * - random cursors round-trip through the codec, and garbage never decodes
 *   into a key that silently restarts paging;
 * - walking every page of a random row set (with duplicate server_seq values
 *   and awkward ids) visits every row exactly once, in order;
 * - the lag tier is resolved on every page, not only the first.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import {
  keysetPage,
  seqIdCursorCodec,
  sliceAfter,
  encodeSeqIdCursor,
  decodeSeqIdCursor,
} from '../server/lib/keysetPage.ts'
import historyRouter, { recordHistoryEvent, clearHistoryEvents } from '../server/routes/history.js'
import { setMockReplicationLag, setMockAsOfLsn } from '../server/db/connection.ts'

/** Small deterministic PRNG so failures reproduce. */
function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const ID_ALPHABET = ['a', 'B', 'z', '0', '9', ':', '-', '_', 'é', ' ']

function randomId(rand) {
  const len = 1 + Math.floor(rand() * 6)
  let out = ''
  for (let i = 0; i < len; i++) out += ID_ALPHABET[Math.floor(rand() * ID_ALPHABET.length)]
  return out
}

function randomRows(rand, n) {
  const seen = new Set()
  const rows = []
  while (rows.length < n) {
    const row = { server_seq: Math.floor(rand() * Math.max(2, n / 3)), id: randomId(rand) }
    const key = `${row.server_seq}:${row.id}`
    if (seen.has(key)) continue // (server_seq, id) is a key: unique by definition
    seen.add(key)
    rows.push(row)
  }
  return rows
}

function fakeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

function fakeResolver(tiers) {
  let calls = 0
  const resolver = async () => {
    const tier = tiers[Math.min(calls, tiers.length - 1)]
    calls++
    return {
      client: null,
      isStale: tier === 'stale',
      lagMs: tier === 'normal' ? 100 : 40_000,
      asOfLsn: '0/1',
      tier: tier === 'stale' ? 'severe' : tier,
      released: false,
      release() {
        this.released = true
      },
    }
  }
  return { resolver, calls: () => calls }
}

describe('seq/id cursor codec', () => {
  it('round-trips 1,000 random keys', () => {
    const rand = rng(1079)
    for (let i = 0; i < 1000; i++) {
      const seq = Math.floor(rand() * 1e9)
      const id = randomId(rand)
      expect(decodeSeqIdCursor(encodeSeqIdCursor(seq, id))).toEqual({ seq, id })
    }
  })

  it('never decodes random garbage into a key that would restart paging', () => {
    const rand = rng(42)
    for (let i = 0; i < 1000; i++) {
      const garbage = Array.from({ length: 1 + Math.floor(rand() * 12) }, () =>
        String.fromCharCode(33 + Math.floor(rand() * 90)),
      ).join('')
      const key = decodeSeqIdCursor(garbage)
      if (key !== null) {
        // Anything that decodes must be a well-formed key that re-encodes to a
        // cursor naming the same position.
        expect(Number.isFinite(key.seq)).toBe(true)
        expect(decodeSeqIdCursor(encodeSeqIdCursor(key.seq, key.id))).toEqual(key)
      }
    }
  })
})

describe('keysetPage()', () => {
  it('visits every row exactly once, in order, for random row sets and page sizes', async () => {
    const rand = rng(7)
    for (let trial = 0; trial < 60; trial++) {
      const rows = randomRows(rand, Math.floor(rand() * 120))
      const limit = 1 + Math.floor(rand() * 25)
      const expected = [...rows].sort(seqIdCursorCodec.compare)
      const { resolver, calls } = fakeResolver(['normal'])

      const seen = []
      let cursor
      let pages = 0
      for (;;) {
        const res = fakeRes()
        const page = await keysetPage({
          res,
          cursor,
          limit,
          codec: seqIdCursorCodec,
          sources: [({ key, take }) => sliceAfter(seqIdCursorCodec, rows, key).slice(0, take)],
          resolveLagTier: resolver,
        })
        expect(page.ok).toBe(true)
        pages++
        expect(page.items.length).toBeLessThanOrEqual(limit)
        seen.push(...page.items)
        expect(res.headers['x-next-cursor']).toBe(page.nextCursor ?? '')
        if (!page.nextCursor) break
        // A cursor is only issued when another non-empty page exists.
        expect(page.hasMore).toBe(true)
        cursor = page.nextCursor
      }

      expect(seen).toEqual(expected)
      expect(pages).toBe(Math.max(1, Math.ceil(expected.length / limit)))
      expect(calls()).toBe(pages) // lag tier resolved once per page
    }
  })

  it('applies the lag tier on every page: a later page can go stale mid-walk', async () => {
    const rows = randomRows(rng(3), 30)
    const { resolver } = fakeResolver(['normal', 'stale'])
    const source = ({ key, take }) => sliceAfter(seqIdCursorCodec, rows, key).slice(0, take)

    const first = await keysetPage({ res: fakeRes(), cursor: undefined, limit: 10, codec: seqIdCursorCodec, sources: [source], resolveLagTier: resolver })
    expect(first.ok).toBe(true)

    const res = fakeRes()
    const second = await keysetPage({ res, cursor: first.nextCursor, limit: 10, codec: seqIdCursorCodec, sources: [source], resolveLagTier: resolver })
    expect(second.ok).toBe(false)
    expect(res.statusCode).toBe(209)
    expect(res.body).toMatchObject({ stale: true, tier: 'severe' })
    expect(res.headers['retry-after']).toBe('5')
  })

  it('rejects a malformed cursor before touching the lag tier', async () => {
    const { resolver, calls } = fakeResolver(['normal'])
    const res = fakeRes()
    const page = await keysetPage({ res, cursor: '%%%', limit: 5, codec: seqIdCursorCodec, sources: [() => []], resolveLagTier: resolver })
    expect(page.ok).toBe(false)
    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({ success: false, error: 'Malformed cursor' })
    expect(calls()).toBe(0)
  })

  it('falls through sources in order and releases the connection', async () => {
    let conn
    const resolver = async () => {
      conn = { client: null, isStale: false, lagMs: 1, asOfLsn: '0/1', tier: 'normal', released: false, release() { this.released = true } }
      return conn
    }
    const page = await keysetPage({
      res: fakeRes(),
      cursor: undefined,
      limit: 2,
      codec: seqIdCursorCodec,
      sources: [() => null, () => [{ server_seq: 1, id: 'a' }]],
      resolveLagTier: resolver,
    })
    expect(page.ok && page.items).toEqual([{ server_seq: 1, id: 'a' }])
    expect(conn.released).toBe(true)
  })
})

describe('history routes on the shared paginator (v0 and v1)', () => {
  let app

  beforeEach(() => {
    clearHistoryEvents()
    setMockReplicationLag(100)
    setMockAsOfLsn('0/16C0000')
    app = express()
    app.use(express.json())
    app.use('/api/v1/history', historyRouter)
    app.use('/api/history', historyRouter)
    const rand = rng(11)
    for (const row of randomRows(rand, 37)) {
      recordHistoryEvent({ ...row, eventType: 'created', requestId: `req-${row.id}`, timestamp: 1, raw: { topics: [], data: {} } })
    }
  })

  afterEach(() => {
    setMockReplicationLag(null)
    setMockAsOfLsn(null)
  })

  it('serves byte-identical bodies and headers on v0 and v1', async () => {
    for (const path of ['?limit=5', '/events?limit=5']) {
      const v0 = await request(app).get(`/api/history${path}`)
      const v1 = await request(app).get(`/api/v1/history${path}`)
      expect(v0.status).toBe(200)
      expect(v1.text).toBe(v0.text)
      expect(v1.headers['x-next-cursor']).toBe(v0.headers['x-next-cursor'])
    }
  })

  it('pages /api/history and /api/history/events to the same row sequence', async () => {
    const walk = async (path, pick) => {
      const ids = []
      let cursor = ''
      for (let guard = 0; guard < 50; guard++) {
        const res = await request(app).get(`${path}?limit=4${cursor ? `&cursor=${cursor}` : ''}`)
        expect(res.status).toBe(200)
        ids.push(...pick(res.body).map((e) => `${e.server_seq}:${e.id}`))
        cursor = res.headers['x-next-cursor']
        if (!cursor) break
      }
      return ids
    }
    const list = await walk('/api/history', (b) => b)
    const events = await walk('/api/history/events', (b) => b.events)
    expect(list).toHaveLength(37)
    expect(new Set(list).size).toBe(37)
    expect(events).toEqual(list)
  })
})
