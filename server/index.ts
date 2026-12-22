import { installSourceResolution } from './bootstrap/sourceResolution.ts'

installSourceResolution()

// Middleware order invariant: core middleware → probes → traffic controls →
// realtime/snapshots/features → frontend → error handling. These modules are
// composed in bootstrap/start.ts: ./bootstrap/middleware.ts, ./bootstrap/routes.ts,
// ./bootstrap/realtime.ts, ./bootstrap/indexer.ts, ./bootstrap/snapshots.ts,
// ./bootstrap/shutdown.ts.
const { createServerRuntime } = await import('./bootstrap/start.ts')
const runtime = await createServerRuntime()

export const { app, chaosEngine, chaosStartup, deployManager, whitelistStore } = runtime
export const startServer = runtime.startServer

startServer()
