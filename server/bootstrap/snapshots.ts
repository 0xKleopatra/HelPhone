/**
 * Soroban contract state snapshots (#1076: moved out of server/index.ts).
 *
 * Kept apart from the emergency routes so a change to the snapshot cron or the
 * export endpoints cannot reorder or affect dispatch middleware.
 */

import type { Express, Request, Response } from 'express'
import { SorobanStateExporter, loadLatestSnapshot } from '../indexer/exporter.ts'

const CRON_INTERVAL_MS = 24 * 60 * 60 * 1000

export const stateExporter = new SorobanStateExporter()

export function installSnapshotRoutes(app: Express): void {
  app.post('/api/state/export', async (_req: Request, res: Response) => {
    try {
      const snapshot = await stateExporter.exportState()
      res.json({ success: true, snapshot })
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message })
    }
  })

  app.get('/api/state/snapshots/latest', (_req: Request, res: Response) => {
    try {
      const snapshot = loadLatestSnapshot()
      if (!snapshot) return res.status(404).json({ success: false, error: 'No snapshots available' })
      res.json({ success: true, snapshot })
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message })
    }
  })
}

/** Daily state backup (interval fallback for a cron). Returns a stop function. */
export function startSnapshotCron(): () => void {
  console.log('[server] Initializing Soroban Contract State Daily Backup Cron...')
  stateExporter.exportState().catch((err) => console.error('[server] Initial state backup error:', err))

  const timer = setInterval(() => {
    console.log('[server] Executing scheduled daily state snapshot export...')
    stateExporter.exportState().catch((err) => console.error('[server] Scheduled state backup error:', err))
  }, CRON_INTERVAL_MS)
  return () => clearInterval(timer)
}
