/**
 * HelPhone server — composition root (#1076).
 *
 * Wiring only: every feature lives in server/bootstrap/. Start with
 * `node --experimental-strip-types server/index.ts` (`npm run server`).
 *
 * Middleware order invariant (top to bottom; each step depends on the ones above):
 *   1. telemetry bootstrap      — instruments every module imported after it
 *   2. core middleware          — compression, keep-alive, logging, CORS, CSP
 *                                 (Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy),
 *                                 JSON body, request metrics, trace id
 *   3. probe routes             — /health/*, /healthz, /readyz, /metrics: never shed
 *   4. traffic controls         — chaos admission, then whitelist, then rate limiter
 *                                 (the limiter honours the whitelist, so it must follow it)
 *   5. realtime + snapshots     — SSE stream, state export endpoints
 *   6. feature routes           — dispatch priority middleware, then the API routers
 *   7. frontend                 — static assets and the SPA fallback, after every API route
 *   8. error handler            — last, so it sees errors from all of the above
 */

import cluster from 'node:cluster'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { installSourceResolution } from './bootstrap/sourceResolution.ts'

// Before the first application import: see bootstrap/sourceResolution.ts.
installSourceResolution()

await import('./telemetryBootstrap.js')
const express = (await import('express')).default
const mw = await import('./bootstrap/middleware.ts')
const routes = await import('./bootstrap/routes.ts')
const realtime = await import('./bootstrap/realtime.ts')
const snapshots = await import('./bootstrap/snapshots.ts')
const indexer = await import('./bootstrap/indexer.ts')
const database = await import('./bootstrap/database.ts')
const { createDeployManager, registerShutdown } = await import('./bootstrap/shutdown.ts')
const { startPrimary } = await import('./bootstrap/cluster.ts')
const { createDispatchRouters } = await import('./routes/dispatch.ts')
const { startRuntimeConfigReload } = await import('./lib/runtimeConfig.js')
const { shutdownTelemetry } = await import('./telemetry.js')
const { ensureProver } = await import('./bootstrap/prover.ts')
const { applyKeepAliveTuning } = await import('./middleware/keepAlive.js')

const PORT = process.env.PORT || 3001

export const { engine: chaosEngine, startup: chaosStartup } = mw.createChaos()
export const deployManager = createDeployManager()
// Loads and validates public/config.json → dispatch; an invalid bound fails boot (#1077).
const dispatch = createDispatchRouters()

export const app = express()
mw.installCoreMiddleware(app)
routes.installProbeRoutes(app, { deployManager, dispatch })
export const { whitelistStore } = mw.installTrafficControls(app, { chaosEngine })
realtime.installRealtimeRoutes(app)
snapshots.installSnapshotRoutes(app)
routes.installFeatureRoutes(app, { dispatch })
routes.installFrontend(app)
app.use(mw.errorHandler)

export function startServer() {
  const background = process.env.NODE_ENV !== 'test'
  const stopReload = startRuntimeConfigReload()
  void database.runStartupMigrations()
  const server = createServer(app)
  const live = realtime.attachRealtime(server, { deployManager })
  const stopPoller = background ? indexer.startContractEventPoller() : () => {}
  let stopSnapshots = () => {}
  let stopMaintenance = () => {}

  server.listen(PORT, () => {
    console.log(`HelPhone server ${process.pid} on http://localhost:${PORT}`)
    stopMaintenance = database.startDatabaseMaintenance()
    if (background) stopSnapshots = snapshots.startSnapshotCron()
    ensureProver().catch((err) => console.error('[prover] Init failed:', err))
  })
  applyKeepAliveTuning(server)

  registerShutdown({
    server,
    deployManager,
    steps: [
      { name: 'timers', run: () => [stopReload, stopPoller, stopSnapshots, stopMaintenance].forEach((stop) => stop()) },
      { name: 'realtime', run: () => live.close() },
      { name: 'telemetry', run: () => shutdownTelemetry() },
    ],
  })
  return server
}

const isDirectRun = process.argv[1] === fileURLToPath(import.meta.url)
if (isDirectRun) {
  if (process.env.NODE_ENV === 'test' || !cluster.isPrimary) startServer()
  else startPrimary()
}
