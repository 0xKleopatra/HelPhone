import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { buildContentSecurityPolicy, buildSecurityHeaders, cspMiddleware } from '../server/middleware/csp.js'

describe('CSP policy', () => {
  it('allows Horizon and Soroban RPC without unsafe-none', () => {
    const policy = buildContentSecurityPolicy()
    expect(policy).toContain('https://horizon-testnet.stellar.org')
    expect(policy).toContain('https://horizon.stellar.org')
    expect(policy).toContain('https://soroban-testnet.stellar.org')
    expect(policy).not.toMatch(/unsafe-none/i)
  })

  it('adds configured Horizon, RPC, and prover origins', () => {
    const policy = buildContentSecurityPolicy({
      horizonUrls: ['https://horizon.example'],
      rpcUrls: ['https://rpc.example'],
      proverUrl: 'https://prover.example/zk',
      extraConnectSrc: ["'none'", "'unsafe-none'"],
    })
    expect(policy).toContain('https://horizon.example')
    expect(policy).toContain('https://rpc.example')
    expect(policy).toContain('https://prover.example/zk')
    const connectSrc = policy.split(';').map(directive => directive.trim()).find(directive => directive.startsWith('connect-src '))
    expect(connectSrc).not.toContain("'none'")
    expect(connectSrc).not.toContain('unsafe-none')
  })

  it('sets COEP credentialless and propagates headers through middleware', () => {
    expect(buildSecurityHeaders()['Cross-Origin-Embedder-Policy']).toBe('credentialless')
    const headers = {}
    let called = false
    cspMiddleware()({}, { setHeader: (name, value) => { headers[name] = value } }, () => { called = true })
    expect(called).toBe(true)
    expect(headers['Content-Security-Policy']).toContain('connect-src')
  })

  it('keeps static-hosting response headers aligned with the Express and Vite policies', () => {
    const config = JSON.parse(readFileSync('vercel.json', 'utf8'))
    const headers = config.headers[0].headers
    const csp = headers.find(header => header.key === 'Content-Security-Policy').value
    expect(csp).toContain('https://horizon-testnet.stellar.org')
    expect(csp).toContain('https://soroban-testnet.stellar.org')
    expect(csp).not.toMatch(/unsafe-none/i)
    expect(headers.find(header => header.key === 'Cross-Origin-Embedder-Policy').value)
      .toBe('credentialless')
  })
})