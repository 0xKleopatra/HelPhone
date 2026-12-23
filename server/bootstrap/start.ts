import express, { type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import * as middleware from './middleware.ts'
import * as routes from './routes.ts'
import * as realtime from './realtime.ts'
import * as snapshots from './snapshots.ts'
import * as shutdown from './shutdown.ts'
import * as indexer from './indexer.ts'
import * as database from './database.ts'
import * as prover from './prover.ts'
import * as db from '../db/connection.ts'
import * as runtimeConfig from '../lib/runtimeConfig.js'
import { createDispatchRouters } from '../routes/dispatch.js'
import { zkRouter } from '../routes/zk.js'
import { apiVersionMiddleware } from '../middleware/apiVersion.ts'
import { getRedis } from '../lib/redis.js'
import { createSupplyChainRouters } from '../routes/supplyChainSecurity.js'
import { shutdownTelemetry } from '../telemetry.js'

const PORT = Number(process.env.PORT || 3001)

export async function createServerRuntime() {
  const { engine: chaosEngine, startup: chaosStartup } = middleware.createChaos()
  const deployManager = shutdown.createDeployManager()
  const dispatch = createDispatchRouters()

  const app = express()
  middleware.installCoreMiddleware(app)
  routes.installProbeRoutes(app, { deployManager, dispatch })
  const { whitelistStore } = middleware.installTrafficControls(app, { chaosEngine })
  realtime.installRealtimeRoutes(app)
  snapshots.installSnapshotRoutes(app)
  routes.installFeatureRoutes(app, { dispatch })

  // #605 fast-path queue shares /zk/aggregate with the full coordinator API:
  // digest requests are handled here; all other payloads fall through to zkRouter.
  const fastPathQueue = new Map<string, {
    commitment: string
    proofCount: number
    status: 'pending'
    enqueuedAt: string
    attempts: number
    bundle: unknown
  }>()
  const maxFastPathQueueEntries = 256

  app.post('/zk/aggregate', (req: Request, res: Response, next: NextFunction) => {
    const { commitment, proofCount, bundle } = req.body || {}
    if (typeof commitment !== 'string' || !/^[0-9a-f]{64}$/i.test(commitment)) return next()
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      return res.status(400).json({ ok: false, error: 'bundle must be an object' })
    }

    const count = Number(proofCount ?? (bundle as { proofCount?: unknown }).proofCount)
    if (!Number.isInteger(count) || count < 1 || count > 5) {
      return res.status(400).json({ ok: false, error: 'proofCount must be an integer from 1 to 5' })
    }

    const key = commitment.toLowerCase()
    if (!fastPathQueue.has(key)) {
      if (fastPathQueue.size >= maxFastPathQueueEntries) {
        return res.status(503).json({ ok: false, error: 'Fast-path aggregation queue is full' })
      }
      fastPathQueue.set(key, {
        commitment: key,
        proofCount: count,
        status: 'pending',
        enqueuedAt: new Date().toISOString(),
        attempts: 0,
        bundle,
      })
    }
    const entry = fastPathQueue.get(key)!
    return res.status(202).json({ ok: true, ...entry, bundle: undefined })
  })

  app.get('/zk/aggregate/:commitment', (req: Request, res: Response, next: NextFunction) => {
    const entry = fastPathQueue.get(String(req.params.commitment).toLowerCase())
    if (!entry) return next()
    return res.json({ ok: true, ...entry, bundle: undefined })
  })

  app.use('/zk', zkRouter)

  const ogRedis = await getRedis()
  if (ogRedis) {
    const { createOGPreviewRouter } = await import('../routes/ogPreview.js')
    const ogClient = ogRedis as unknown as {
      getBuffer(key: string): Promise<Buffer | null>
      setex(key: string, ttl: number, buf: Buffer): Promise<unknown>
      del(key: string): Promise<number>
    }
    app.use('/api/og-preview', createOGPreviewRouter(ogClient))
  }

  const { api: supplyChainApi, metrics: supplyChainMetrics } = createSupplyChainRouters()
  app.use('/api/supply-chain', apiVersionMiddleware('v1'), supplyChainApi)
  app.use('/metrics/security', supplyChainMetrics)
  routes.installFrontend(app)
  app.use(middleware.errorHandler)

  function startServer() {
    const background = process.env.NODE_ENV !== 'test'
    const stopReload = background ? runtimeConfig.startRuntimeConfigReload() : () => {}
    void database.runStartupMigrations()
    const server = createServer(app)
    const live = realtime.attachRealtime(server, { deployManager })
    let stopSnapshots = () => {}
    let stopMaintenance = () => {}

    server.listen(PORT, () => {
      console.log(`HelPhone server ${process.pid} on http://localhost:${PORT}`)
      if (background) {
        stopMaintenance = database.startDatabaseMaintenance()
        stopSnapshots = snapshots.startSnapshotCron()
        prover.ensureProver().catch((err: unknown) => console.error('[prover] Init failed:', err))

        if (process.env.SOROBAN_RPC_URL && process.env.INDEXER_CONTRACT_ID && process.env.DATABASE_URL) {
          void indexer.startIndexerBootstrap({
            rpcUrl: process.env.SOROBAN_RPC_URL,
            networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
            contractId: process.env.INDEXER_CONTRACT_ID,
            pollIntervalMs: Number(process.env.INDEXER_POLL_INTERVAL_MS || 15_000),
            renewalIntervalMs: Number(process.env.INDEXER_RENEWAL_INTERVAL_MS || 60_000),
            renewalContractIds: (process.env.INDEXER_RENEWAL_CONTRACT_IDS || process.env.INDEXER_CONTRACT_ID)
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean),
            rentEnvelopeMaxStroops: Number(process.env.INDEXER_RENT_ENVELOPE_MAX_STROOPS || 0),
            dbPool: db.getPool(),
          }).catch((err: unknown) => console.error('[bootstrap.indexer] failed to start', err))
        }
      }
    })

    shutdown.registerShutdown({
      server,
      deployManager,
      steps: [
        {
          name: 'timers',
          run: async () => {
            [stopReload, stopSnapshots, stopMaintenance].forEach((stop) => stop())
            await indexer.stopIndexerBootstrap()
          },
        },
        { name: 'realtime', run: () => live.close() },
        { name: 'telemetry', run: () => shutdownTelemetry() },
      ],
    })

    return server
  }

  return { app, chaosEngine, chaosStartup, deployManager, whitelistStore, startServer }
}
