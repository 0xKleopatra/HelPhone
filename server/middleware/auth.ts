import type { Request, Response, NextFunction } from 'express'
import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  isSessionRevoked,
  renewSessionIfNeeded,
  verifySessionToken,
} from '../lib/session-store.js'

export type AuthenticatedUser =
  | { id: string; username?: string; algorithm: 'webauthn'; sessionId?: string; uv?: boolean }
  | { publicKey: string; algorithm: string; timestamp: number }

export type AuthResult =
  | { ok: true; user: AuthenticatedUser; renewalToken?: string }
  | { ok: false; status: number; error: string }

/** True when the request carries any of the signature headers. */
export function hasAuthHeaders(req: Request): boolean {
  return Boolean(req.header('X-Signature') || req.header('X-Public-Key') || req.header('X-Timestamp'))
}

async function cryptoVerifiers() {
  return import('../../src/lib/crypto.js')
}

type KeyGenerationState = {
  current: number
  previous: number | null
  revoked: Set<number>
  rotatedAt: number
}

const KEY_GENERATION_OVERLAP_MS = 60_000
const keyGenerationStore = new Map<string, KeyGenerationState>()

export function keyGenerationFingerprint(publicKey: string): string {
  return createHmac('sha256', 'helphone-keygen-audit').update(publicKey).digest('hex').slice(0, 16)
}

function getKeyGenerationState(publicKey: string): KeyGenerationState {
  let state = keyGenerationStore.get(publicKey)
  if (!state) {
    state = { current: 0, previous: null, revoked: new Set<number>(), rotatedAt: 0 }
    keyGenerationStore.set(publicKey, state)
  }
  return state
}

export function recordKeyGeneration(publicKey: string, generation: number, now = Date.now()): void {
  const state = getKeyGenerationState(publicKey)
  if (generation > state.current) {
    if (state.previous !== null) state.revoked.add(state.previous)
    state.previous = state.current || null
    state.current = generation
    state.rotatedAt = now
  }
}

export function revokeKeyGeneration(publicKey: string, generation: number): void {
  getKeyGenerationState(publicKey).revoked.add(generation)
}

export function clearKeyGenerationStore(): void {
  keyGenerationStore.clear()
}

function auditKeyGeneration(publicKey: string, generation: number, outcome: string): void {
  console.info('[auth.key-rotation]', {
    event: 'key_generation_auth',
    fingerprint: keyGenerationFingerprint(publicKey),
    generation,
    outcome,
  })
}

function verifyKeyGeneration(publicKey: string, generation: number, now = Date.now()): AuthResult | { ok: true } {
  const state = getKeyGenerationState(publicKey)
  if (state.revoked.has(generation)) {
    auditKeyGeneration(publicKey, generation, 'revoked')
    return { ok: false, status: 401, error: 'Key generation revoked' }
  }
  if (state.current === 0 || generation === state.current) {
    recordKeyGeneration(publicKey, generation, now)
    auditKeyGeneration(publicKey, generation, 'accepted')
    return { ok: true }
  }
  if (state.previous !== null && generation === state.previous) {
    const withinOverlap = now - state.rotatedAt <= KEY_GENERATION_OVERLAP_MS
    if (!withinOverlap) {
      revokeKeyGeneration(publicKey, generation)
      auditKeyGeneration(publicKey, generation, 'overlap-expired')
      return { ok: false, status: 401, error: 'Key generation overlap expired' }
    }
    auditKeyGeneration(publicKey, generation, 'accepted-previous')
    return { ok: true }
  }
  if (generation > state.current) {
    recordKeyGeneration(publicKey, generation, now)
    auditKeyGeneration(publicKey, generation, 'accepted-rotated')
    return { ok: true }
  }
  auditKeyGeneration(publicKey, generation, 'stale')
  return { ok: false, status: 401, error: 'Stale key generation' }
}

function verifyLegacySessionToken(token: string): { sub: string; username?: string; exp: number; jti?: string } | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) return null
  const unsigned = `${parts[0]}.${parts[1]}`
  const expected = createHmac('sha256', process.env.SESSION_SECRET).update(unsigned).digest()
  const actual = Buffer.from(parts[2], 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (header.alg !== 'HS256' || !claims.sub || !Number.isFinite(claims.exp)) return null
    return claims
  } catch {
    return null
  }
}

export async function verifyBearerSession(token: string): Promise<AuthResult> {
  const verified = await verifySessionToken(token)
  const claims = verified ?? verifyLegacySessionToken(token)
  if (!claims || claims.exp <= Date.now() / 1000) {
    return { ok: false, status: 401, error: 'Expired or invalid passkey session' }
  }
  if (claims.jti && await isSessionRevoked(claims.jti)) {
    return { ok: false, status: 401, error: 'Passkey session has been revoked' }
  }
  const renewal = claims.jti ? await renewSessionIfNeeded(token, claims) : null
  return {
    ok: true,
    // #924: fail closed. Only an explicit uv=true claim counts as user-verified;
    // a legacy token or a missing claim is treated as UV-less.
    user: {
      id: claims.sub,
      username: claims.username,
      algorithm: 'webauthn',
      sessionId: claims.jti,
      uv: claims.uv === true,
    },
    renewalToken: renewal?.token,
  }
}

/**
 * Verify the cryptographic auth headers of a request. Shared by the REST
 * middleware and the GraphQL context so both enforce identical rules.
 */
export async function verifyRequestAuth(req: Request): Promise<AuthResult> {
  const bearer = req.header('Authorization')?.match(/^Bearer ([A-Za-z0-9_.-]+)$/)?.[1]
  if (bearer) return verifyBearerSession(bearer)

  const signature = req.header('X-Signature')
  const publicKey = req.header('X-Public-Key')
  const timestampStr = req.header('X-Timestamp')
  const algorithm = req.header('X-Algorithm') || 'ed25519'

  if (!signature || !publicKey || !timestampStr) {
    return {
      ok: false,
      status: 401,
      error: 'Missing required cryptographic authentication headers (X-Signature, X-Public-Key, X-Timestamp)',
    }
  }

  const timestamp = parseInt(timestampStr, 10)
  const now = Date.now()
  const offset = Number(req.header('X-Clock-Offset') ?? 0)
  const accuracy = Number(req.header('X-Clock-Accuracy') ?? 0)
  const clockBoundValid = Number.isFinite(offset) && Math.abs(offset) <= 60 * 60_000
    && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 30_000
  const correctedTimestamp = timestamp + (clockBoundValid ? offset : 0)
  const tolerance = 5 * 60_000 + (clockBoundValid ? accuracy : 0)
  if (Number.isNaN(timestamp) || Math.abs(now - correctedTimestamp) > tolerance) {
    return {
      ok: false,
      status: 401,
      error: 'Request timestamp expired or outside freshness tolerance boundary',
    }
  }

  const bodyStr = req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : ''
  const canonicalPayload = `${req.method}:${req.path}:${timestampStr}:${bodyStr}`

  let isValid = false
  if (algorithm === 'ed25519') {
    const { verifyEd25519Signature } = await cryptoVerifiers()
    isValid = verifyEd25519Signature(canonicalPayload, signature, publicKey)
  } else if (algorithm === 'webauthn-p256') {
    const clientDataJSON = req.header('X-Client-Data-JSON') || ''
    const authenticatorData = req.header('X-Authenticator-Data') || ''
    const challenge = req.header('X-Expected-Challenge') || timestampStr

    if (!clientDataJSON || !authenticatorData) {
      return {
        ok: false,
        status: 400,
        error: 'Missing WebAuthn headers (X-Client-Data-JSON, X-Authenticator-Data)',
      }
    }

    const { verifyWebAuthnSignature } = await cryptoVerifiers()
    const webauthnRes = await verifyWebAuthnSignature(
      clientDataJSON,
      authenticatorData,
      signature,
      challenge,
      publicKey,
    )
    isValid = webauthnRes.verified
  } else {
    return { ok: false, status: 400, error: `Unsupported algorithm: ${algorithm}` }
  }

  if (!isValid) {
    return {
      ok: false,
      status: 401,
      error: 'Cryptographic signature verification failed or payload tampered',
    }
  }

  const generationHeader = req.header('X-Key-Generation')
  if (generationHeader !== undefined) {
    const generation = Number.parseInt(generationHeader, 10)
    if (!Number.isFinite(generation) || generation < 0) {
      return { ok: false, status: 401, error: 'Invalid key generation header' }
    }
    const generationResult = verifyKeyGeneration(publicKey, generation)
    if (!generationResult.ok) return generationResult
  }

  return { ok: true, user: { publicKey, algorithm, timestamp } }
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await verifyRequestAuth(req)
    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error })
    }
    if (result.renewalToken) res.setHeader('X-Session-Renewal', result.renewalToken)
    ;(req as any).authenticatedUser = result.user
    next()
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Auth verification failure' })
  }
}
