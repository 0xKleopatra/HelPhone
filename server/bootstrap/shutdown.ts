/**
 * The one shared shutdown path (#1076, spike #758).
 *
 * `registerShutdown()` is the only place in the server that listens for
 * SIGTERM/SIGINT. It is idempotent, so a second caller cannot add a second
 * handler, and a second signal while draining is ignored. The zero-downtime
 * deploy manager drains WebSocket clients (DEPLOY_DRAIN notice + resumeSeq)
 * before anything else closes, and `/readyz` reports 503 while it does.
 */

import type { Server } from 'node:http'
import { ZeroDowntimeDeployManager } from '../lib/zeroDowntimeDeploy.js'

/** #758: gates traffic with /readyz and owns WebSocket draining. */
export function createDeployManager() {
  return new ZeroDowntimeDeployManager({
    maxIndexerLag: Number(process.env.DEPLOY_MAX_INDEXER_LAG) || 50,
    drainTimeoutMs: Number(process.env.DEPLOY_DRAIN_TIMEOUT_MS) || 15000,
  })
}

export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const

export interface ShutdownStep {
  name: string
  run: () => unknown
}

export interface ShutdownOptions {
  server?: Server
  deployManager?: { initiateGracefulDrain(): Promise<unknown> }
  /** Run in order after the drain and before the HTTP server closes. */
  steps?: ShutdownStep[]
  /** Hard deadline: exit even if a step or a keep-alive socket hangs. */
  timeoutMs?: number
  exit?: (code: number) => void
  log?: Pick<Console, 'log' | 'error'>
}

let registered: { shutdown: (signal?: string) => Promise<void>; onSignal: (signal: string) => void } | null = null

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    // Idle keep-alive sockets would otherwise hold close() open until they time out.
    server.closeIdleConnections?.()
  })
}

/**
 * Register the process shutdown handler exactly once. Returns the shutdown
 * function so callers (and tests) can trigger the same path directly.
 */
export function registerShutdown(options: ShutdownOptions): (signal?: string) => Promise<void> {
  if (registered) return registered.shutdown

  const {
    server,
    deployManager,
    steps = [],
    timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 30_000,
    exit = (code: number) => process.exit(code),
    log = console,
  } = options

  let inFlight: Promise<void> | null = null

  const shutdown = (signal = 'shutdown'): Promise<void> => {
    if (inFlight) return inFlight
    log.log(`[shutdown] ${signal} received; draining`)
    const deadline = setTimeout(() => {
      log.error(`[shutdown] still running after ${timeoutMs}ms; exiting`)
      exit(1)
    }, timeoutMs)
    deadline.unref?.()

    inFlight = (async () => {
      let failed = false
      const attempt = async (name: string, run: () => unknown) => {
        try {
          await run()
        } catch (err) {
          failed = true
          log.error(`[shutdown] ${name} failed:`, (err as Error)?.message ?? err)
        }
      }
      if (deployManager) await attempt('drain', () => deployManager.initiateGracefulDrain())
      for (const step of steps) await attempt(step.name, step.run)
      if (server) await attempt('http', () => closeServer(server))
      clearTimeout(deadline)
      log.log('[shutdown] complete')
      exit(failed ? 1 : 0)
    })()
    return inFlight
  }

  const onSignal = (signal: string) => void shutdown(signal)
  for (const signal of SHUTDOWN_SIGNALS) process.on(signal, onSignal)
  registered = { shutdown, onSignal }
  return shutdown
}

/** Tests only: forget the registration and remove its listeners. */
export function resetShutdownForTests(): void {
  if (registered) for (const signal of SHUTDOWN_SIGNALS) process.off(signal, registered.onSignal)
  registered = null
}
