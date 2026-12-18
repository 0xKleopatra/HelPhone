/**
 * Contract event bridge (#1076: moved out of server/index.js).
 *
 * Issue #177: the frontend used to poll the contract directly on a timer (one
 * RPC round-trip per connected browser, every few seconds). Instead, this
 * server polls Soroban RPC's getEvents ONCE on an interval — no true push
 * exists at the Soroban RPC layer, so this is the honest mechanism — and
 * re-broadcasts new events through `realtime.ts`. That turns N client-side
 * polls into 1 server-side poll + fan-out.
 */

import { rpc } from '@stellar/stellar-sdk'
import { observeDuration } from '../middleware/metrics.js'
import { broadcast } from './realtime.ts'

export const CONTRACT_ID = process.env.HELPHONE_CONTRACT_ID || 'CDP5XZ7UYCGSQBYRDYM2OEAUQJULBZPULSQXK7LGNAJTRXRG3VHZLSHY'
export const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'
const EVENT_POLL_MS = Number(process.env.EVENT_POLL_MS || 2000)

// Topics published by contract/contracts/helphone-contract/src/lib.rs.
const REQUEST_LIFECYCLE_TOPICS = new Set(['RqCreated', 'RqAcptd', 'LocUpd', 'Arrived', 'Resolved', 'Cancelled'])

const rpcServer = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') })
let eventCursor: number | null = null // Soroban RPC pagination cursor; null until the first poll seeds it

function decodeTopicSymbol(topicScVal: any): string | null {
  try {
    return topicScVal?.sym?.() ? topicScVal.sym().toString() : null
  } catch {
    return null
  }
}

async function seedCursor(): Promise<number> {
  const latest = await rpcServer.getLatestLedger()
  // Soroban RPC only retains a bounded recent-event window; start a few
  // ledgers back so events from just before boot are not missed.
  return Math.max(1, latest.sequence - 100)
}

export async function pollContractEvents(): Promise<void> {
  const startedAt = process.hrtime.bigint()
  try {
    if (eventCursor === null) eventCursor = await seedCursor()
    const res = await rpcServer.getEvents({
      startLedger: eventCursor,
      filters: [{ type: 'contract', contractIds: [CONTRACT_ID] }],
      limit: 100,
    })
    for (const ev of res.events || []) {
      const topic = decodeTopicSymbol(ev.topic?.[0])
      if (topic && REQUEST_LIFECYCLE_TOPICS.has(topic)) broadcast({ topic, ledger: ev.ledger, id: ev.id })
    }
    if (typeof res.latestLedger === 'number') eventCursor = res.latestLedger + 1
  } catch (err) {
    // A single failed poll must not kill the loop or drop the cursor — just
    // retry next tick. Logged so operators can notice sustained failure.
    console.error('[events] poll failed:', (err as Error).message || err)
  } finally {
    observeDuration('helphone_soroban_rpc_duration_seconds', { operation: 'get_events' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
  }
}

/** Start polling; returns a stop function for the shutdown path. */
export function startContractEventPoller(): () => void {
  const timer = setInterval(pollContractEvents, EVENT_POLL_MS)
  return () => clearInterval(timer)
}
