/**
 * Cross-cutting HTTP middleware (#1076).
 *
 * Installed by the composition root in `server/index.ts` in two groups whose
 * relative order is part of the middleware-order invariant documented there:
 *
 *   installCoreMiddleware    → compression, keep-alive, logging, CORS, CSP,
 *                              body parsing, request metrics, trace id
 *   installTrafficControls   → chaos admission, whitelist, rate limiter
 *
 * Probe routes (health/readiness/metrics) are installed between the two groups
 * so a load balancer probe is never shed by chaos admission or rate limiting.
 */

import type { ErrorRequestHandler, Express, NextFunction, Request, RequestHandler, Response } from 'express'
import express from 'express'
import { traceIdFromRequest } from '../telemetry.js'
import { ChaosEngine, armStartupChaos } from '../lib/chaosEngine.js'
import { createChaosAdmissionMiddleware, createChaosAdminRouter } from '../middleware/chaos.js'
import { compression as brotliCompression } from '../middleware/compression.js'
import { logger, poolMonitorMiddleware } from '../middleware/logger.js'
import { requestMetrics } from '../middleware/metrics.js'
import { createCorsMiddleware } from '../middleware/cors.js'
import { createCspMiddleware } from '../middleware/csp.ts'
import { keepAliveMiddleware } from '../middleware/keepAlive.js'
import {
  createDefaultRedisClient,
  createWhitelistAdminRouter,
  createWhitelistMiddleware,
  createWhitelistStore,
  isWhitelisted,
} from '../middleware/whitelist.js'
import { getRedis, isRedisConfigured } from '../lib/redis.js'

// ── Rate limiter ─────────────────────────────────────────────────────────────
// Counts requests per IP within a fixed window and returns 429 when the limit
// is exceeded. With REDIS_URL set the counter lives in Redis so every Render
// replica shares one budget; without it, each process keeps its own in-memory
// counter (single-instance dev and tests).
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60)

// Atomic increment + expiry: the TTL is set only when the key is first created,
// so a crash between the two commands cannot leave a counter that never expires.
const FIXED_WINDOW_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return c`

export interface RateLimiterOptions {
  windowMs?: number
  max?: number
  skip?: (req: Request) => boolean
  keyPrefix?: string
}

export type RateLimiter = RequestHandler & { _reset: () => void }

export function createRateLimiter({
  windowMs = RATE_LIMIT_WINDOW_MS,
  max = RATE_LIMIT_MAX,
  skip = isWhitelisted,
  keyPrefix = 'ratelimit:general',
}: RateLimiterOptions = {}): RateLimiter {
  const hits = new Map<string, { start: number; count: number }>()
  const redisPending = isRedisConfigured() ? getRedis() : null

  function cleanup(now: number) {
    for (const [key, entry] of hits) {
      if (now - entry.start > windowMs) hits.delete(key)
    }
  }

  function tooMany(res: Response) {
    return res.status(429).json({ success: false, error: 'Too many requests. Please try again later.' })
  }

  // Shared budget across replicas. Fails open on Redis errors so emergency
  // traffic keeps flowing during an outage; every failure is logged for alerting.
  async function sharedMiddleware(req: Request, res: Response, next: NextFunction) {
    if (skip(req)) return next()
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    let count: number
    try {
      const redis = await redisPending
      if (!redis) throw new Error('Redis client unavailable')
      count = Number(await redis.eval(FIXED_WINDOW_LUA, 1, `${keyPrefix}:${ip}`, windowMs))
    } catch (err) {
      console.error(`[rate-limit] Redis unavailable, failing open: ${(err as Error).message}`)
      return next()
    }
    res.setHeader('X-RateLimit-Limit', max)
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - count))
    if (count > max) return tooMany(res)
    next()
  }

  const middleware = ((req: Request, res: Response, next: NextFunction) => {
    if (redisPending) return sharedMiddleware(req, res, next)
    // Whitelisted emergency-service callers bypass throttling entirely.
    if (skip(req)) return next()
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    const now = Date.now()
    cleanup(now)

    const entry = hits.get(ip)
    if (!entry || now - entry.start > windowMs) {
      hits.set(ip, { start: now, count: 1 })
    } else {
      entry.count++
    }

    const current = hits.get(ip)!
    res.setHeader('X-RateLimit-Limit', max)
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - current.count))
    res.setHeader('X-RateLimit-Reset', new Date(current.start + windowMs).toISOString())

    if (current.count > max) return tooMany(res)
    next()
  }) as RateLimiter

  // Exposed for tests: reset internal state.
  middleware._reset = () => hits.clear()
  return middleware
}

// ── Error handler ────────────────────────────────────────────────────────────
// Formats unhandled errors into a consistent JSON envelope so the client always
// receives a parseable response, never an HTML stack trace.
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500
  const message = process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message || 'Internal server error'

  console.error(`[error] ${status}: ${message}`)
  res.status(status).json({
    success: false,
    error: message,
    ...(process.env.NODE_ENV !== 'production' && err.stack ? { stack: err.stack } : {}),
  })
}

// ── Chaos engine ─────────────────────────────────────────────────────────────
// #769: fault injection is opt-in and fails closed in production. When no
// scenario is armed the engine reports no faults and admission is a no-op.
export function createChaos() {
  const engine = new ChaosEngine()
  const startup = armStartupChaos(engine)
  if (startup.armed) console.warn(`[chaos] armed ${startup.run.scenario} (${startup.config.reason})`)
  return { engine, startup }
}

/** Transport, security headers, parsing and request observability. */
export function installCoreMiddleware(app: Express): void {
  // Behind a proxy (Render), req.ip is the proxy unless TRUST_PROXY is set to
  // the number of hops (e.g. "1"); whitelist matching and rate limiting use it.
  if (process.env.TRUST_PROXY) {
    const hops = Number(process.env.TRUST_PROXY)
    app.set('trust proxy', Number.isNaN(hops) ? process.env.TRUST_PROXY : hops)
  }

  // Brotli & gzip dynamic compression (threshold 1KB, bypasses binary assets).
  // The only compression layer: server/index.js also stacked the generic
  // `compression` package after it, and the two both wrapped res.end, so
  // every response failed with "Cannot set headers after they are sent".
  app.use(brotliCompression({ threshold: 1024, debug: process.env.DEBUG_COMPRESSION === 'true' }))
  // Reuse TCP sockets across sequential requests (see middleware/keepAlive.js).
  app.use(keepAliveMiddleware())
  app.use(logger({ slowThresholdMs: 1000 }))
  app.use(poolMonitorMiddleware)
  // Restricted CORS policy with a 24h preflight cache.
  app.use(createCorsMiddleware())
  // Nonce-based CSP plus Cross-Origin-Opener-Policy: same-origin and
  // Cross-Origin-Embedder-Policy: credentialless (#581, middleware/csp.ts).
  app.use(createCspMiddleware())
  app.use(express.json({ limit: '1mb' }))
  app.use(requestMetrics)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = traceIdFromRequest(req)
    if (traceId) res.setHeader('x-trace-id', traceId)
    next()
  })
}

export interface TrafficControlOptions {
  chaosEngine: InstanceType<typeof ChaosEngine>
}

/**
 * Bulkhead shed order (#769), then the emergency-service whitelist, then the
 * rate limiter. The whitelist must run before the limiter, which honours it.
 */
export function installTrafficControls(app: Express, { chaosEngine }: TrafficControlOptions) {
  app.use(createChaosAdmissionMiddleware(chaosEngine))
  app.use('/admin/chaos', createChaosAdminRouter(chaosEngine))

  const whitelistStore = createWhitelistStore(createDefaultRedisClient())
  const whitelist = createWhitelistMiddleware(whitelistStore)
  app.use(whitelist)
  app.use(
    '/admin/whitelist',
    createWhitelistAdminRouter({
      store: whitelistStore,
      adminToken: process.env.WHITELIST_ADMIN_TOKEN,
      onChange: () => whitelist.invalidate(),
    }),
  )

  // Rate limiter on all routes (disabled in test).
  if (process.env.NODE_ENV !== 'test') app.use(createRateLimiter())
  return { whitelistStore }
}
