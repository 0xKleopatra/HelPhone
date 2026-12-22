#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCheckpointReconciler } from '../../src/lib/checkpointReconciler.js'
import { createMemoryStorage, createOutboxStore } from '../../src/lib/outbox.js'
import { __resetMemoryLocks } from '../../src/lib/submissionLock.js'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(scriptDir, '../..')
const resultsPath = resolve(rootDir, 'docs/spikes/results/zk-aggregation.json')

function parseArgs(argv) {
  const options = { submit: false, killWalletMidflight: false, wallets: 1, replays: 2, mode: 'aggregation' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--submit') options.submit = true
    else if (arg === '--kill-wallet-midflight') options.killWalletMidflight = true
    else if (arg === '--mode') options.mode = argv[++i] || options.mode
    else if (arg === '--n') options.n = Number(argv[++i])
    else if (arg === '--wallets') options.wallets = Number(argv[++i])
    else if (arg === '--replays') options.replays = Number(argv[++i])
    else if (arg === '--output') options.output = resolve(process.cwd(), argv[++i])
  }
  options.dispatchCount = Math.max(1, Math.min(100, Math.trunc(options.n ?? options.wallets ?? 1)))
  options.replays = Math.max(1, Math.min(50, Math.trunc(options.replays || 1)))
  return options
}

function txHashFor(idempotencyKey) {
  // Deterministic mock chain hash: this harness validates race semantics only.
  return idempotencyKey.padEnd(64, '0').slice(0, 64)
}

async function runDispatchRace(options, index, runStartedAt) {
  let now = runStartedAt
  const chainByIdempotencyKey = new Map()
  let contractExecutionCount = 0
  let walletCalls = 0
  const store = createOutboxStore({ storage: createMemoryStorage(), now: () => now })
  const reconciler = createCheckpointReconciler({
    store,
    now: () => now,
    fetchTransaction: async hash => {
      const exists = [...chainByIdempotencyKey.values()].includes(hash)
      return exists
        ? { status: 'success', hash, ledger: 1000 + index }
        : { status: 'not_found', hash }
    },
    pollOptions: { maxPolls: 1 },
    lockOptions: { leaseMs: 30_000 },
  })
  const dispatchUuid = `spike-${String(index + 1).padStart(4, '0')}`
  await reconciler.begin({ dispatchUuid, scope: 'benchmark', action: 'submit-race' })
  const ready = await reconciler.proofReady(dispatchUuid, { nullifier: String(5000 + index) })

  const submit = async row => {
    walletCalls += 1
    let hash = chainByIdempotencyKey.get(row.idempotencyKey)
    if (!hash) {
      hash = txHashFor(row.idempotencyKey)
      chainByIdempotencyKey.set(row.idempotencyKey, hash)
      contractExecutionCount += 1
    }
    if (options.killWalletMidflight && walletCalls === 1) {
      const error = new Error('Wallet disconnected after simulated chain acceptance')
      error.code = 'DISCONNECTED'
      throw error
    }
    return { hash }
  }

  const initial = await reconciler.submitPrimary(dispatchUuid, () => submit(ready))
  if (options.killWalletMidflight && initial.row.status === 'submitted-pending') {
    now += 10 * 60 * 1000 + 1
    await reconciler.reconcile(dispatchUuid)
    await Promise.all(Array.from({ length: options.replays }, () =>
      reconciler.replayAll({ primary: submit }, { at: now }),
    ))
  }

  const row = reconciler.getRow(dispatchUuid)
  return {
    dispatchUuid,
    status: row?.status || 'missing',
    idempotencyKey: row?.idempotencyKey || null,
    nullifierReused: row?.nullifier === ready.nullifier,
    walletCalls,
    contractExecutionCount,
    confirmedHash: row?.confirmedHash || null,
    ledger: row?.ledger ?? null,
    confirmed: row?.status === 'confirmed',
    duplicateConfirmed: row?.duplicateConfirmed === true,
    events: reconciler.events().map(event => event.type),
  }
}

async function appendResult(path, result) {
  await mkdir(dirname(path), { recursive: true })
  let data = { schemaVersion: 1, runs: [] }
  try {
    const existing = JSON.parse(await readFile(path, 'utf8'))
    if (existing && Array.isArray(existing.runs)) data = existing
  } catch {
    // Initialize a new results document when none exists or it is empty.
  }
  data.runs.push(result)
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  __resetMemoryLocks()
  const startedAt = Date.now()
  const results = []
  for (let i = 0; i < options.dispatchCount; i += 1) {
    results.push(await runDispatchRace(options, i, startedAt))
  }
  const summary = {
    schemaVersion: 1,
    mode: options.mode,
    execution: 'deterministic in-memory simulation; no testnet transactions or wallet are used',
    killWalletMidflight: options.killWalletMidflight,
    replayWorkers: options.replays,
    dispatchCount: results.length,
    confirmedCount: results.filter(result => result.confirmed).length,
    duplicateConfirmedCount: results.filter(result => result.duplicateConfirmed).length,
    contractExecutions: results.reduce((total, result) => total + result.contractExecutionCount, 0),
    elapsedMs: Date.now() - startedAt,
    receipts: results,
  }
  console.log(JSON.stringify(summary, null, 2))
  if (options.submit) await appendResult(options.output || resultsPath, summary)
  if (summary.confirmedCount !== summary.dispatchCount || summary.duplicateConfirmedCount !== 0) {
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})