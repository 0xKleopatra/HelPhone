import express, { Request, Response } from 'express'
import cors from 'cors'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import {
  rpc,
  TransactionBuilder,
  Operation,
  Account,
  Keypair,
  BASE_FEE,
  Networks,
  nativeToScVal,
  SorobanDataBuilder,
} from '@stellar/stellar-sdk'
import { SorobanStateExporter, loadLatestSnapshot } from './indexer/exporter.js'
import { authMiddleware } from './middleware/auth.js'
import { requireUvTier } from './middleware/uvTier.js'
import { createCspMiddleware, createHtmlHandler } from './middleware/csp.js'
import {
  createHttp2PushMiddleware,
  optionsFromEnv as http2PushOptionsFromEnv,
} from './middleware/http2Push.js'
import { createPasskeyAuthRouter } from './routes/passkey-auth.js'
import { createFederationRouter } from './routes/federation.js'
import { createDispatchRouters } from './routes/dispatch.js'
import { createDispatchPriorityMiddleware } from './middleware/dispatchPriority.js'
import { syncRouter } from './routes/sync.js'
import historyRouter from './routes/history.js'
import { createDocsRouter } from './routes/docs.js'
import { apiVersionMiddleware } from './middleware/apiVersion.ts'
import { eventsRouter } from './routes/events.ts'
import { attachTelemetryWebSocket } from './telemetry.js'
import { zkRouter } from './routes/zk.js'
import { createOGPreviewRouter } from './routes/ogPreview.js'
import { createSupplyChainRouters } from './routes/supplyChainSecurity.js'
import { getRedis } from './lib/redis.js'
import { startIndexerBootstrap, getIndexerBootstrapStatus } from './bootstrap/indexer.ts'
import { getPool } from './db/connection.ts'

const PORT = process.env.PORT || 3001

export const { engine: chaosEngine, startup: chaosStartup } = mw.createChaos()
export const deployManager = createDeployManager()
const dispatch = createDispatchRouters()

export const app = express()

// Middleware order is intentional: probes remain available during overload,
// while application routes run behind admission, whitelist, and rate controls.
middleware.installCoreMiddleware(app)
installProbeRoutes(app, { deployManager, dispatch })
export const { whitelistStore } = middleware.installTrafficControls(app, { chaosEngine })
installRealtimeRoutes(app)
installSnapshotRoutes(app)
installFeatureRoutes(app, { dispatch })
installFrontend(app)
app.use(middleware.errorHandler)

export function startServer() {
  const background = process.env.NODE_ENV !== 'test'
  const stopReload = startRuntimeConfigReload()
  void runStartupMigrations()

  const server = createServer(app)
  const realtime = attachRealtime(server, { deployManager })
  let stopSnapshots = () => {}
  let stopMaintenance = () => {}

  applyKeepAliveTuning(server)
  server.listen(PORT, () => {
    console.log(`HelPhone server ${process.pid} on http://localhost:${PORT}`)
    if (!background) return

    stopMaintenance = startDatabaseMaintenance()
    stopSnapshots = startSnapshotCron()
    void ensureProver().catch((err) => console.error('[prover] Init failed:', err))

    if (process.env.DATABASE_URL) {
      void startIndexerBootstrap({
        rpcUrl: process.env.SOROBAN_RPC_URL || RPC_URL,
        networkPassphrase:
          process.env.SOROBAN_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
        contractId: process.env.INDEXER_CONTRACT_ID || CONTRACT_ID,
        pollIntervalMs: Number(process.env.INDEXER_POLL_INTERVAL_MS || 15_000),
        renewalIntervalMs: Number(process.env.INDEXER_RENEWAL_INTERVAL_MS || 60_000),
        renewalContractIds: (process.env.INDEXER_RENEWAL_CONTRACT_IDS || process.env.INDEXER_CONTRACT_ID || CONTRACT_ID)
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
        rentEnvelopeMaxStroops: Number(process.env.INDEXER_RENT_ENVELOPE_MAX_STROOPS || 0),
        dbPool: getPool(),
      }).catch((err) => console.error('[bootstrap.indexer] failed to start', err))
    }
  })

  registerShutdown({
    server,
    deployManager,
    steps: [
      {
        name: 'timers',
        run: () => {
          stopReload()
          stopSnapshots()
          stopMaintenance()
        },
      },
      { name: 'indexer', run: () => stopIndexerBootstrap() },
      { name: 'realtime', run: () => realtime.close() },
      { name: 'telemetry', run: () => shutdownTelemetry() },
    ],
  })

  return server
}

const { api: supplyChainApi, metrics: supplyChainMetrics } = createSupplyChainRouters()
app.use('/api/supply-chain', apiVersionMiddleware('v1'), supplyChainApi)
app.use('/metrics/security', supplyChainMetrics)

const stateExporter = new SorobanStateExporter()

// Health Check Endpoints
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', server: 'helphone-indexer-server', timestamp: new Date().toISOString() })
})

app.get('/readyz', (_req: Request, res: Response) => {
  const indexer = getIndexerBootstrapStatus()
  const ready = !indexer.renewalSuspended
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    indexer: {
      leader: indexer.leader,
      lastIndexedLedger: indexer.lastIndexedLedger,
      lastLagSeconds: indexer.lastLagSeconds,
      renewalSuspended: indexer.renewalSuspended,
      renewalLastRunAt: indexer.renewalLastRunAt,
      renewalSpentStroops: indexer.renewalSpentStroops,
    },
    timestamp: new Date().toISOString(),
  })
})

// Soroban State Export Endpoints
app.post('/api/state/export', async (_req: Request, res: Response) => {
  try {
    const snapshot = await stateExporter.exportState()
    res.json({ success: true, snapshot })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

app.get('/api/state/snapshots/latest', (_req: Request, res: Response) => {
  try {
    const snapshot = loadLatestSnapshot()
    if (!snapshot) {
      return res.status(404).json({ success: false, error: 'No snapshots available' })
    }
    res.json({ success: true, snapshot })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

// Secure Authenticated Endpoint Example using Cryptographic Auth Middleware
// #924 / ADR-026: a sensitive action needs a UV-verified passkey session.
app.post('/api/protected/action', authMiddleware, requireUvTier, (req: Request, res: Response) => {
  res.json({ success: true, message: 'Authenticated payload verified successfully', user: (req as any).authenticatedUser })
})

// Built frontend (nonce-injected HTML). Only active when `vite build` output
// exists, so an API-only deployment keeps behaving exactly as before.
const DIST_DIR = join(__dirname, '..', 'dist')

// HTTP/2 push / preload hints for the built entry chunks
// (see middleware/http2Push.ts). Reads dist/.vite/manifest.json at startup and
// re-reads it whenever a release changes the asset hashes, so the `Link`
// header always matches the files that were actually deployed.
app.use(createHttp2PushMiddleware({ ...http2PushOptionsFromEnv(process.env, { distDir: DIST_DIR }) }))
app.use(express.static(DIST_DIR, { index: false }))
app.get(/^\/(?!api\/|zk\/|health$|metrics).*/, createHtmlHandler({ htmlPath: join(DIST_DIR, 'index.html') }))

// Automated Daily State Snapshot Cron (Interval fallback)
const CRON_INTERVAL_MS = 24 * 60 * 60 * 1000
let exporterInterval: NodeJS.Timeout | null = null

function scheduleStateBackup() {
  console.log('[server] Initializing Soroban Contract State Daily Backup Cron...')
  stateExporter.exportState().catch((err) => console.error('[server] Initial state backup error:', err))

  exporterInterval = setInterval(() => {
    console.log('[server] Executing scheduled daily state snapshot export...')
    stateExporter.exportState().catch((err) => console.error('[server] Scheduled state backup error:', err))
  }, CRON_INTERVAL_MS)
}

if (process.env.NODE_ENV !== 'test') {
  // Apply schema migrations automatically at boot so the database schema
  // stays in sync on every deploy (non-fatal; server serves even on failure).
  void runMigrationsAtStartup()

  const server = app.listen(PORT, () => {
    console.log(`HelPhone Server running on http://localhost:${PORT}`)
    // Off-peak VACUUM ANALYZE / REINDEX CONCURRENTLY (opt-in: DB_MAINTENANCE_ENABLED=true)
    if (getMaintenanceConfig().enabled) startMaintenanceScheduler()
    scheduleStateBackup()

    // #1114: start indexer daemon, backfill and rent renewer from bootstrap.
    if (process.env.SOROBAN_RPC_URL && process.env.INDEXER_CONTRACT_ID && process.env.DATABASE_URL) {
      void startIndexerBootstrap({
        rpcUrl: process.env.SOROBAN_RPC_URL,
        networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
        contractId: process.env.INDEXER_CONTRACT_ID,
        pollIntervalMs: Number(process.env.INDEXER_POLL_INTERVAL_MS || 15_000),
        renewalIntervalMs: Number(process.env.INDEXER_RENEWAL_INTERVAL_MS || 60_000),
        renewalContractIds: (process.env.INDEXER_RENEWAL_CONTRACT_IDS || process.env.INDEXER_CONTRACT_ID)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        rentEnvelopeMaxStroops: Number(process.env.INDEXER_RENT_ENVELOPE_MAX_STROOPS || 0),
        dbPool: getPool() as unknown as { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
      } as any).catch((err) => console.error('[bootstrap.indexer] failed to start', err))
    }
  })
  attachTelemetryWebSocket(server)
  applyKeepAliveTuning(server)
}
