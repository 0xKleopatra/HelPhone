import { ZeroDowntimeDeployManager } from '../lib/zeroDowntimeDeploy.js'
import { startIndexer, getLastIndexedLedger } from '../indexer/daemon.ts'
import { startBackfillScheduler, type BackfillFetcher } from '../indexer/backfill.ts'
import { RentRenewer } from '../indexer/rentRenewer.ts'
import { observeLink } from '../middleware/metrics.ts'

export const RPC_URL =
  process.env.SOROBAN_RPC_URL ||
  process.env.VITE_STELLAR_TESTNET_RPC_URL ||
  'https://soroban-testnet.stellar.org'
export const CONTRACT_ID =
  process.env.INDEXER_CONTRACT_ID ||
  process.env.VITE_HELPHONE_CONTRACT_ID ||
  'CDP5XZ7UYCGSQBYRDYM2OEAUQJULBZPULSQXK7LGNAJTRXRG3VHZLSHY'

export interface IndexerBootstrapConfig {
  rpcUrl: string
  networkPassphrase: string
  contractId: string
  pollIntervalMs?: number
  backfillIntervalMs?: number
  renewalIntervalMs?: number
  renewalContractIds?: string[]
  rentSourceKeypair?: unknown
  rentEnvelopeMaxStroops?: number
  dbPool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }
  pgLockClient?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }
  backfillFetcher?: BackfillFetcher
}

export interface IndexerBootstrapStatus {
  leader: boolean
  startedAt: number | null
  lastIndexedLedger: number
  lastLagSeconds: number | null
  renewalSuspended: boolean
  renewalLastRunAt: number | null
  renewalSpentStroops: number
}

const status: IndexerBootstrapStatus = {
  leader: false,
  startedAt: null,
  lastIndexedLedger: 0,
  lastLagSeconds: null,
  renewalSuspended: false,
  renewalLastRunAt: null,
  renewalSpentStroops: 0,
}

let stopFns: Array<() => void | Promise<void>> = []
let running = false

export function getIndexerBootstrapStatus(): IndexerBootstrapStatus {
  return { ...status }
}

export function resetIndexerBootstrapStatusForTests(): void {
  status.leader = false
  status.startedAt = null
  status.lastIndexedLedger = 0
  status.lastLagSeconds = null
  status.renewalSuspended = false
  status.renewalLastRunAt = null
  status.renewalSpentStroops = 0
  stopFns = []
  running = false
}

async function recordLag(dbPool: IndexerBootstrapConfig['dbPool']): Promise<void> {
  try {
    const last = await getLastIndexedLedger(dbPool)
    status.lastIndexedLedger = last
  } catch {
    // best-effort; lag still reported from indexer observations
  }
}

export async function startIndexerBootstrap(config: IndexerBootstrapConfig): Promise<IndexerBootstrapStatus> {
  if (running) return getIndexerBootstrapStatus()
  running = true
  status.startedAt = Date.now()

  const manager = new ZeroDowntimeDeployManager()
  const lockClient = config.pgLockClient ?? (config.dbPool as any)
  status.leader = await manager.tryAcquireIndexerLeadership(lockClient)
  if (!status.leader) {
    running = false
    return getIndexerBootstrapStatus()
  }

  const pollIntervalMs = config.pollIntervalMs ?? 15_000
  const abort = new AbortController()
  stopFns.push(() => abort.abort())

  // Indexer daemon (leader-only). Runs until aborted.
  const cascadeIds = [
    config.contractId,
    process.env.HELPHONE_DAO_CONTRACT_ID,
    process.env.AEGIS_VAULT_ID,
    process.env.EMERGENCY_VAULT_ID,
    process.env.MAINTAINER_VAULT_ID,
  ].filter((id): id is string => Boolean(id && id.trim()));

  void startIndexer({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    contractId: config.contractId,
    contractIds: [...new Set(cascadeIds)],
    pollIntervalMs,
    dbPool: config.dbPool,
    maxQueue: Number(process.env.INDEXER_MAX_QUEUE) || 1000,
    poolPressureThreshold: Number(process.env.POOL_PRESSURE_THRESHOLD) || 0.8,
  } as any).catch((err) => {
    if (!abort.signal.aborted) console.error('[bootstrap.indexer] daemon stopped', err)
  })

  // Gap-driven backfill scheduler.
  if (config.backfillFetcher) {
    const stopBackfill = startBackfillScheduler(config.dbPool as any, config.backfillFetcher, {
      intervalMs: config.backfillIntervalMs ?? 30_000,
    })
    stopFns.push(stopBackfill)
  }

  // Rent renewal with cost-envelope suspension (HP-P018).
  const renewer = new RentRenewer(config.rpcUrl, config.networkPassphrase)
  const renewalIds = config.renewalContractIds ?? (config.contractId ? [config.contractId] : [])
  const envelope = config.rentEnvelopeMaxStroops ?? 0
  const renewalTimer = setInterval(async () => {
    if (abort.signal.aborted) return
    if (envelope > 0 && status.renewalSpentStroops >= envelope) {
      status.renewalSuspended = true
      console.warn('[bootstrap.indexer] rent renewal suspended: cost envelope exceeded', {
        spentStroops: status.renewalSpentStroops,
        envelopeStroops: envelope,
      })
      return
    }
    if (!config.rentSourceKeypair || renewalIds.length === 0) return
    try {
      const results = await renewer.scanAndRenewAll(renewalIds, config.rentSourceKeypair)
      status.renewalLastRunAt = Date.now()
      for (const r of results) {
        if (r.renewed) status.renewalSpentStroops += 10_000 // fee charged in renewIfNeeded
      }
      status.renewalSuspended = envelope > 0 && status.renewalSpentStroops >= envelope
    } catch (err) {
      console.error('[bootstrap.indexer] rent renewal pass failed', err)
    }
  }, config.renewalIntervalMs ?? 60_000)
  renewalTimer.unref?.()
  stopFns.push(() => clearInterval(renewalTimer))

  const lagTimer = setInterval(() => {
    void recordLag(config.dbPool)
    if (status.lastLagSeconds !== null) observeLink('indexer.lag', status.lastLagSeconds)
  }, 15_000)
  lagTimer.unref?.()
  stopFns.push(() => clearInterval(lagTimer))

  const onSigterm = async () => {
    await stopIndexerBootstrap(manager, lockClient)
  }
  process.once('SIGTERM', onSigterm)
  stopFns.push(() => {
    process.off('SIGTERM', onSigterm)
  })

  return getIndexerBootstrapStatus()
}

export async function stopIndexerBootstrap(
  manager = new ZeroDowntimeDeployManager(),
  lockClient?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
): Promise<void> {
  if (!running && stopFns.length === 0) return
  running = false
  const fns = stopFns.splice(0, stopFns.length)
  for (const fn of fns) {
    try { await fn() } catch { /* best-effort stop */ }
  }
  if (status.leader && lockClient) {
    try { await manager.releaseIndexerLeadership(lockClient) } catch { /* best-effort */ }
  }
  status.leader = false
}
