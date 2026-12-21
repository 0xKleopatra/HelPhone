/**
 * Database lifecycle at boot (#1076: moved out of server/index.js).
 */

import { startMaintenanceScheduler } from '../db/maintenance.js'
import { getMaintenanceConfig } from '../env.js'

/**
 * Apply schema migrations so the schema stays in sync on every deploy.
 * Non-fatal: the server keeps serving if the database is unreachable.
 */
export function runStartupMigrations(): Promise<void> {
  return import('../db/migrator.js')
    .then(({ runMigrationsAtStartup }) => runMigrationsAtStartup())
    .then(() => undefined)
    .catch((err) => console.error('[migrate] startup failure:', err))
}

/** Off-peak VACUUM ANALYZE / REINDEX CONCURRENTLY (opt-in: DB_MAINTENANCE_ENABLED=true). */
export function startDatabaseMaintenance(): () => void {
  if (!getMaintenanceConfig().enabled) return () => {}
  const scheduler = startMaintenanceScheduler()
  return () => scheduler.stop()
}
