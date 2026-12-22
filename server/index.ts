import express from 'express'
import { createServer } from 'node:http'
import { applyKeepAliveTuning } from './middleware/keepAlive.ts'
import { shutdownTelemetry } from './telemetry.js'
import { getPool } from './db/connection.ts'
import { createDispatchRouters } from './routes/dispatch.ts'
import * as middleware from './bootstrap/middleware.ts'
import { installFeatureRoutes, installFrontend, installProbeRoutes } from './bootstrap/routes.ts'
import { attachRealtime, installRealtimeRoutes } from './bootstrap/realtime.ts'
import { installSnapshotRoutes, startSnapshotCron } from './bootstrap/snapshots.ts'
import { runStartupMigrations, startDatabaseMaintenance } from './bootstrap/database.ts'
import { createDeployManager, registerShutdown } from './bootstrap/shutdown.ts'
import { CONTRACT_ID, RPC_URL, startIndexerBootstrap, stopIndexerBootstrap } from './bootstrap/indexer.ts'
import { ensureProver } from './bootstrap/prover.ts'
import { startRuntimeConfigReload } from './lib/runtimeConfig.js'

const PORT = Number(process.env.PORT) || 3001

export const { engine: chaosEngine, startup: chaosStartup } = middleware.createChaos()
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

if (process.env.NODE_ENV !== 'test') startServer()
