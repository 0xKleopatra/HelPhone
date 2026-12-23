/**
 * HTTP routes (#1076), in three groups installed at fixed points of the
 * middleware order in `server/index.ts`:
 *
 *   installProbeRoutes    — liveness/readiness/metrics, before traffic controls
 *   installFeatureRoutes  — API surface, after traffic controls
 *   installFrontend       — built SPA, last, so it never shadows an API route
 */

import type { Express, NextFunction, Request, Response } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { rpc } from '@stellar/stellar-sdk'
import { telemetryErrorHandler, renderTelemetryMetrics, enforceKillSwitch } from '../telemetry.js'
import { clockSyncHandler } from '../lib/clockSync.js'
import { renderMetrics } from '../middleware/metrics.ts'
import { getPool } from '../db/connection.ts'
import { authMiddleware } from '../middleware/auth.ts'
import { requireUvTier } from '../middleware/uvTier.ts'
import { createHtmlHandler } from '../middleware/csp.ts'
import { createHttp2PushMiddleware, optionsFromEnv as http2PushOptionsFromEnv } from '../middleware/http2Push.ts'
import { apiVersionMiddleware } from '../middleware/apiVersion.ts'
import { createDispatchPriorityMiddleware } from '../middleware/dispatchPriority.ts'
import { createPasskeyAuthRouter } from '../routes/passkey-auth.js'
import { createFederationRouter } from '../routes/federation.ts'
import type { createDispatchRouters } from '../routes/dispatch.ts'
import { syncRouter } from '../routes/sync.ts'
import historyRouter from '../routes/history.ts'
import { createHealthRouter } from '../routes/health.js'
import { createDocsRouter } from '../routes/docs.ts'
import { eventsRouter } from '../routes/events.ts'
import { runtimeConfig, runtimeAudit, reloadRuntimeConfig } from '../lib/runtimeConfig.js'
import { toDispatchBoundsConfig } from '../../src/schemas/dispatch.ts'
import { isProverReady, proveHandler } from './prover.ts'

const CONTRACT_ID = process.env.INDEXER_CONTRACT_ID || ''
const RPC_URL = process.env.SOROBAN_RPC_URL || process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org'

type DispatchRouters = ReturnType<typeof createDispatchRouters>

interface DeployManagerLike {
  checkHealthz(): unknown
  checkReadyz(): { httpCode: number }
}

/** JSON-safe active dispatch bounds, identical in shape to public/config.json. */
export function dispatchDiagnostics(dispatch: DispatchRouters) {
  const metrics = dispatch.queue.getMetrics()
  return {
    adr: 'ADR-020',
    source: 'public/config.json#dispatch',
    bounds: toDispatchBoundsConfig(dispatch.queue.getBounds()),
    memoryBudgetItems: metrics.memoryBudget,
  }
}

/** Liveness, readiness and metrics. Never shed by chaos or rate limiting. */
export function installProbeRoutes(
  app: Express,
  { deployManager, dispatch }: { deployManager: DeployManagerLike; dispatch: DispatchRouters },
): void {
  app.use(
    '/health',
    createHealthRouter({ readiness: isProverReady, dispatch: () => dispatchDiagnostics(dispatch) }),
  )
  // #758: /healthz is liveness (Render health check); /readyz is the traffic
  // gate and stays 503 until migrations are applied and indexer lag is bounded.
  app.get('/healthz', (_req: Request, res: Response) => res.json(deployManager.checkHealthz()))
  app.get('/readyz', (_req: Request, res: Response) => {
    const ready = deployManager.checkReadyz()
    res.status(ready.httpCode).json(ready)
  })
  app.get('/metrics', (req: Request, res: Response) => {
    const token = process.env.METRICS_BEARER_TOKEN
    if (token && req.get('authorization') !== `Bearer ${token}`) return res.status(401).end()
    res.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics() + renderTelemetryMetrics())
  })
  app.post('/api/telemetry/errors', (req: Request, res: Response) => telemetryErrorHandler(req, res))
  app.get('/api/time', clockSyncHandler)
}

// ── Ranking API (#151) ──────────────────────────────────────────────────────
// Exposes ranking data through the server so period filtering can be applied.
// The contract returns all-time rankings only; when it adds per-period data,
// the server can pass the period through to the contract call.
const RANKING_CACHE_TTL = 30_000
let rankingCache: any[] | null = null
let rankingCacheTime = 0

async function fetchRankingFromContract(): Promise<any[]> {
  const now = Date.now()
  if (rankingCache && now - rankingCacheTime < RANKING_CACHE_TTL) return rankingCache
  const { Contract, TransactionBuilder, Networks, Keypair, Account, BASE_FEE, scValToNative } = await import('@stellar/stellar-sdk')
  const serverRpc = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') })
  const source = new Account(Keypair.random().publicKey(), '0')
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(CONTRACT_ID).call('get_ranking'))
    .setTimeout(30)
    .build()
  const sim: any = await serverRpc.simulateTransaction(tx)
  if (!sim.result) return []
  const raw = scValToNative(sim.result.retval)
  const entries = Array.isArray(raw) ? raw : []
  rankingCache = entries
  rankingCacheTime = now
  return entries
}

// ── User preferences (#137) and feedback (#139) ─────────────────────────────
const preferencesStore = new Map<string, Record<string, unknown>>()
const feedbackStore = new Map<number, Record<string, unknown>>()
const ALLOWED_PREF_KEYS = new Set([
  'nickname',
  'contact',
  'gender',
  'mapStyleIndex',
  'selectedChar',
  'notificationsEnabled',
  'language',
])

function sanitizePreferences(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const clean: Record<string, unknown> = {}
  for (const key of ALLOWED_PREF_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) clean[key] = (raw as Record<string, unknown>)[key]
  }
  return clean
}

function isValidStellarAddress(addr: unknown): addr is string {
  return typeof addr === 'string' && /^G[A-Z2-7]{55}$/.test(addr)
}

// ── Runtime secret rotation (#760) ──────────────────────────────────────────
// Responses expose fingerprints/status only — never secret values.
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const configured = process.env.ADMIN_API_TOKEN
  if (!configured || typeof configured !== 'string') return res.status(404).json({ error: 'Not found' })
  const a = Buffer.from(configured)
  const b = Buffer.from(String(req.get('x-admin-token') || ''))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(401).json({ error: 'Unauthorized' })
  return next()
}

function healthHandler(_req: Request, res: Response) {
  let poolStats = null
  try {
    poolStats = getPool().getStats()
  } catch {
    // Pool metrics are best-effort; health must still respond.
  }
  const ready = isProverReady()
  res.json({
    status: ready ? 'ready' : 'warming',
    ready,
    pool: poolStats,
    compression: { threshold: 1024, encodings: ['br', 'gzip'] },
  })
}

/** The API surface. Runs after chaos admission, the whitelist and rate limiting. */
export function installFeatureRoutes(app: Express, { dispatch }: { dispatch: DispatchRouters }): void {
  app.use('/api/auth/passkey', createPasskeyAuthRouter())
  // ADR-020: tier from message type only, before any dispatch route sees the request.
  app.use(createDispatchPriorityMiddleware())

  const federationRouter = createFederationRouter()
  app.use('/api/v1/dispatch', apiVersionMiddleware('v1'), dispatch.api)
  app.use('/api/v1/sync', apiVersionMiddleware('v1'), syncRouter)
  app.use('/api/v1/history', apiVersionMiddleware('v1'), historyRouter)
  app.use('/api/v1/federation', apiVersionMiddleware('v1'), federationRouter)
  app.use('/api/dispatch', apiVersionMiddleware('v0'), dispatch.api)
  app.use('/metrics', dispatch.metrics)
  app.use('/api/sync', apiVersionMiddleware('v0'), syncRouter)
  app.use('/api/history', apiVersionMiddleware('v0'), historyRouter)
  app.use('/api/federation', apiVersionMiddleware('v0'), federationRouter)
  app.use('/docs', createDocsRouter())
  app.use('/api/events', eventsRouter)

  app.get('/health', healthHandler)
  app.get('/zk/health', healthHandler)
  // Pool observability: detailed pool stats.
  app.get('/health/pool', (_req: Request, res: Response) => {
    try {
      res.json({ ok: true, pool: getPool().monitor() })
    } catch (e) {
      res.status(500).json({ ok: false, error: (e as Error).message })
    }
  })
  app.post('/zk/prove', proveHandler)

  app.get('/api/ranking', async (req: Request, res: Response) => {
    try {
      const { period = 'All Time', limit = '50' } = req.query as Record<string, string>
      const maxLimit = Math.min(Math.max(1, parseInt(limit, 10) || 50), 200)
      const entries = await fetchRankingFromContract()
      const sorted = entries
        .filter((e) => e && typeof e.responder === 'string' && Number.isFinite(e.total_arrivals))
        .sort((a, b) => b.total_arrivals - a.total_arrivals)
        .slice(0, maxLimit)
      res.json({ period, entries: sorted })
    } catch (err) {
      console.error('[ranking] Error:', (err as Error).message || err)
      res.status(500).json({ error: 'Failed to fetch ranking' })
    }
  })

  app.get('/api/preferences/:address', (req: Request, res: Response) => {
    const { address } = req.params
    if (!isValidStellarAddress(address)) return res.status(400).json({ error: 'Invalid Stellar address' })
    res.json({ address, preferences: preferencesStore.get(address) || {} })
  })

  app.post('/api/preferences/:address', (req: Request, res: Response) => {
    const { address } = req.params
    if (!isValidStellarAddress(address)) return res.status(400).json({ error: 'Invalid Stellar address' })
    const merged = { ...(preferencesStore.get(address) || {}), ...sanitizePreferences(req.body) }
    preferencesStore.set(address, merged)
    res.json({ address, preferences: merged })
  })

  app.post('/api/feedback', (req: Request, res: Response) => {
    const { requestId, responderAddress, rating, comment } = req.body
    if (!Number.isFinite(Number(requestId))) return res.status(400).json({ error: 'Missing or invalid requestId' })
    const ratingNum = Number(rating)
    if (!Number.isFinite(ratingNum) || ratingNum < 1 || ratingNum > 5) {
      return res.status(400).json({ error: 'rating must be 1–5' })
    }
    const entry = {
      requestId: Number(requestId),
      responderAddress: isValidStellarAddress(responderAddress) ? responderAddress : null,
      rating: Math.round(ratingNum),
      comment: typeof comment === 'string' ? comment.slice(0, 500) : '',
      createdAt: new Date().toISOString(),
    }
    feedbackStore.set(Number(requestId), entry)
    console.log(`[feedback] req=${requestId} rating=${entry.rating}`)
    res.json({ success: true, entry })
  })

  app.get('/api/feedback/:requestId', (req: Request, res: Response) => {
    const id = Number(req.params.requestId)
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid requestId' })
    const entry = feedbackStore.get(id)
    if (!entry) return res.status(404).json({ error: 'Not found' })
    res.json(entry)
  })

  // Soroban footprint inspection (#517): simulates a contract call so clients
  // can pre-attach the read-only / read-write ledger keys it needs.
  app.post('/api/soroban/footprint/inspect', enforceKillSwitch('soroban.submit'), async (req: Request, res: Response) => {
    try {
      const { contractId, functionName, args = [] } = req.body || {}
      if (typeof contractId !== 'string' || !contractId) {
        return res.status(400).json({ success: false, error: 'contractId is required' })
      }
      if (typeof functionName !== 'string' || !functionName) {
        return res.status(400).json({ success: false, error: 'functionName is required' })
      }

      const { Account, Keypair, BASE_FEE, Networks, TransactionBuilder, Operation, nativeToScVal, SorobanDataBuilder } =
        await import('@stellar/stellar-sdk')
      const simServer = new rpc.Server(RPC_URL, { timeout: 30_000 } as any)
      const source = new Account(Keypair.random().publicKey(), '0')
      const probe = new TransactionBuilder(source, {
        fee: BASE_FEE,
        networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE || Networks.TESTNET,
      })
        .addOperation(
          Operation.invokeContractFunction({
            contract: contractId,
            function: functionName,
            args: args.map((arg: any) =>
              arg && typeof arg === 'object' && arg.type && 'value' in arg
                ? nativeToScVal(arg.value, { type: arg.type })
                : nativeToScVal(arg),
            ),
          }),
        )
        .setTimeout(30)
        .build()

      const sim: any = await simServer.simulateTransaction(probe)
      if (sim?.error) return res.status(422).json({ success: false, error: String(sim.error) })

      let builder
      if (typeof sim?.transactionData === 'string') builder = new SorobanDataBuilder(sim.transactionData)
      else if (sim?.transactionData?.build) builder = new SorobanDataBuilder(sim.transactionData.build())
      else builder = new SorobanDataBuilder()

      res.json({
        success: true,
        template: {
          contractId,
          functionName,
          readOnlyCount: builder.getReadOnly().length,
          readWriteCount: builder.getReadWrite().length,
          resourceFee: String(sim?.minResourceFee ?? '0'),
          footprintXdr: builder.build().toXDR('base64'),
        },
      })
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error)?.message || String(err) })
    }
  })

  app.get('/api/admin/rotation-status', requireAdmin, (_req: Request, res: Response) => {
    res.json({ success: true, ...runtimeConfig.status(), audit: runtimeAudit.history().length })
  })

  app.post('/api/admin/reload-secrets', requireAdmin, async (_req: Request, res: Response) => {
    try {
      res.json({ success: true, ...(await reloadRuntimeConfig()) })
    } catch (err) {
      // Fail closed: the active snapshot is untouched. Error messages from the
      // manager list target names, never values.
      const typed = err as { code?: string; message: string }
      res.status(409).json({ success: false, code: typed.code ?? 'ROTATION_FAILED', error: typed.message })
    }
  })

  // #924 / ADR-026: a sensitive action needs a UV-verified passkey session.
  app.post('/api/protected/action', authMiddleware, requireUvTier, (req: Request, res: Response) => {
    res.json({ success: true, message: 'Authenticated payload verified successfully', user: (req as any).authenticatedUser })
  })
}

const DIST_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist')

/**
 * Built frontend (nonce-injected HTML). Only serves when `vite build` output
 * exists, so an API-only deployment behaves exactly as before. HTTP/2 push /
 * preload hints come from dist/.vite/manifest.json (middleware/http2Push.ts).
 */
export function installFrontend(app: Express): void {
  app.use(createHttp2PushMiddleware({ ...http2PushOptionsFromEnv(process.env, { distDir: DIST_DIR }) }))
  app.use(express.static(DIST_DIR, { index: false }))
  app.get(/^\/(?!api\/|zk\/|health$|metrics).*/, createHtmlHandler({ htmlPath: join(DIST_DIR, 'index.html') }))
}
