import { describe, it, expect } from 'vitest'

import { resolveAllowedOrigins, isOriginAllowed } from '../server/middleware/cors.ts'

describe('ZK prover CORS defaults', () => {
  it('includes local Vite and localhost origins when no env override is set', () => {
    const allowed = resolveAllowedOrigins({})

    expect(allowed).toContain('http://localhost:3000')
    expect(allowed).toContain('http://127.0.0.1:3000')
    expect(allowed).toContain('http://localhost:5173')
  })

  it('allows localhost origins and rejects untrusted domains', () => {
    expect(isOriginAllowed('http://localhost:3000')).toBe(true)
    expect(isOriginAllowed('http://127.0.0.1:3001')).toBe(true)
    expect(isOriginAllowed('https://evil.example')).toBe(false)
  })
})
