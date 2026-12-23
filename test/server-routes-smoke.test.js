import { describe, expect, it, vi, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.mock('canvas', () => ({
  default: {
    createCanvas: () => ({
      getContext: () => ({
        fillRect: vi.fn(),
        fillText: vi.fn(),
        fillStyle: '',
        font: '',
      }),
      toBuffer: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    }),
  },
}))

function createMockRedis() {
  const store = new Map()
  return {
    getBuffer: vi.fn(async (key) => store.get(key) ?? null),
    setex: vi.fn(async (key, _ttl, buf) => {
      store.set(key, buf)
      return 'OK'
    }),
    del: vi.fn(async (key) => {
      const existed = store.delete(key)
      return existed ? 1 : 0
    }),
  }
}

import { zkRouter } from '../server/routes/zk.js'
import { createOGPreviewRouter } from '../server/routes/ogPreview.js'
import { createSupplyChainRouters } from '../server/routes/supplyChainSecurity.js'

describe('Production route smoke tests (#1115)', () => {
  let app

  beforeEach(() => {
    app = express()
    app.use(express.json())
    app.use('/zk', zkRouter)
    const redis = createMockRedis()
    app.use(
      '/api/og-preview',
      createOGPreviewRouter(redis, { requestExists: () => true }),
    )
    const { api: scApi, metrics: scMetrics } = createSupplyChainRouters()
    app.use('/api/supply-chain', scApi)
    app.use('/metrics/security', scMetrics)
  })

  it('GET /zk/health responds in production', async () => {
    const res = await request(app).get('/zk/health')
    expect(res.status).toBe(200)
  })

  it('GET /api/og-preview/:requestId responds in production', async () => {
    const res = await request(app)
      .get('/api/og-preview/req-1')
      .set('X-Tenant-Id', 'team-a')
    expect(res.status).toBe(200)
  })

  it('GET /api/supply-chain responds in production', async () => {
    const res = await request(app).get('/api/supply-chain')
    expect(res.status).toBe(200)
  })

  it('GET /metrics/security responds in production', async () => {
    const res = await request(app).get('/metrics/security')
    expect(res.status).toBe(200)
  })
})
