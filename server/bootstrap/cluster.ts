/**
 * Cluster supervision (#1076: moved out of server/index.js).
 *
 * The primary forks one worker per core (or WEB_CONCURRENCY) and restarts a
 * worker that dies. On SIGTERM/SIGINT the primary goes through the shared
 * shutdown path: it stops restarting workers, forwards the signal so each
 * worker runs its own drain, and exits once they have all gone.
 */

import cluster from 'node:cluster'
import { availableParallelism } from 'node:os'
import { registerShutdown } from './shutdown.ts'

export function workerCount(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.WEB_CONCURRENCY)
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : Math.max(1, availableParallelism())
}

/** Fork workers and supervise them. Only call on the primary. */
export function startPrimary(): void {
  const workers = workerCount()
  console.log(`[cluster] Primary ${process.pid} starting ${workers} workers`)
  let stopping = false

  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return
    console.error(`[cluster] Worker ${worker.process.pid} exited (${signal || code}); restarting`)
    cluster.fork()
  })
  for (let i = 0; i < workers; i++) cluster.fork()

  registerShutdown({
    steps: [
      {
        name: 'workers',
        run: () =>
          new Promise<void>((resolve) => {
            stopping = true
            const alive = Object.values(cluster.workers ?? {}).filter((w) => w && !w.isDead())
            if (alive.length === 0) return resolve()
            let remaining = alive.length
            for (const worker of alive) {
              worker!.once('exit', () => {
                remaining -= 1
                if (remaining === 0) resolve()
              })
              worker!.process.kill('SIGTERM')
            }
          }),
      },
    ],
  })
}
