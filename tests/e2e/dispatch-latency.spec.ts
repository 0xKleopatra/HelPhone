import { test, expect } from '@playwright/test'

// #605 — dispatch latency policy. Deterministic: exercises the pure deadline
// policy and asset sharding helpers served by Vite; no WASM proving needed.
test.describe('ZK dispatch latency policy (#605)', () => {
  test('enforces a 30 s deadline with the fast-path strategy for N=5', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    const policy = await page.evaluate(async () => {
      const mod = await import('/src/lib/zkDispatch.js')
      const floor = mod.evaluateDispatchPolicy({
        n: 5,
        deadlineMs: mod.DEFAULT_DISPATCH_DEADLINE_MS,
        profile: 'floor-android',
      })
      const m1 = mod.evaluateDispatchPolicy({
        n: 5,
        deadlineMs: mod.DEFAULT_DISPATCH_DEADLINE_MS,
        profile: 'apple-m1',
      })
      const n1Fast = mod.evaluateDispatchPolicy({
        n: 1,
        deadlineMs: mod.DEFAULT_DISPATCH_DEADLINE_MS,
        profile: 'floor-android',
      })
      return {
        defaultDeadlineMs: mod.DEFAULT_DISPATCH_DEADLINE_MS,
        fastPathStrategy: mod.FAST_PATH_STRATEGY,
        fastPathMaxProofs: mod.FAST_PATH_MAX_PROOFS,
        floor,
        m1,
        n1Fast,
      }
    })

    expect(policy.defaultDeadlineMs).toBe(30_000)
    expect(policy.fastPathMaxProofs).toBe(5)
    expect(policy.floor.strategy).toBe(policy.fastPathStrategy)
    expect(policy.floor.fastPath).toBe(true)
    expect(policy.floor.meetsDeadline).toBe(true)
    expect(policy.floor.aggregateFeasible).toBe(false)
    expect(policy.floor.backgroundAggregation.required).toBe(true)
    expect(policy.m1.strategy).toBe(policy.fastPathStrategy)
    expect(policy.m1.meetsDeadline).toBe(true)
    expect(policy.n1Fast.strategy).toBe(policy.fastPathStrategy)
  })

  test('serves cross-origin isolation headers for threaded proving', async ({ page }) => {
    const response = await page.goto('/', { waitUntil: 'domcontentloaded' })
    expect(response).not.toBeNull()
    const headers = response!.headers()
    expect(headers['cross-origin-opener-policy']).toBe('same-origin')
    expect(headers['cross-origin-embedder-policy']).toBe('credentialless')
    const isolated = await page.evaluate(() => ({
      crossOriginIsolated: globalThis.crossOriginIsolated,
      hasSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    }))
    expect(isolated.hasSharedArrayBuffer).toBe(true)
    expect(isolated.crossOriginIsolated).toBe(true)
  })

  test('ships the sharded aegis manifest with integrity metadata', async ({ request }) => {
    const response = await request.get('/zk-assets/aegis.manifest.json')
    expect(response.ok()).toBe(true)
    const manifest = await response.json()
    expect(manifest.version).toBe(1)
    expect(manifest.bytes).toBeGreaterThan(0)
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.chunks.length).toBeGreaterThan(0)
    for (const chunk of manifest.chunks) {
      expect(chunk.file).toMatch(/^aegis\.chunk\d{4}$/)
      expect(chunk.sha256).toMatch(/^[0-9a-f]{64}$/)
      const chunkResponse = await request.get(`/zk-assets/${chunk.file}`)
      expect(chunkResponse.ok()).toBe(true)
      const body = await chunkResponse.body()
      expect(body.length).toBe(chunk.bytes)
    }
  })
})
