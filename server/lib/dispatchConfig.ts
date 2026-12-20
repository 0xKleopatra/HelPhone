/**
 * Server-side dispatch configuration.
 *
 * The ADR-020 queue bounds and overload behaviour are public feature config in
 * `public/config.json` so operators can tune them without a redeploy of code.
 *
 * #1077: the queue bounds and memory budget are validated by the shared schema
 * in `src/schemas/dispatch.ts`, the same module the client-side queue uses.
 * A bound that is present but invalid throws `DispatchConfigError` and fails
 * boot; an absent key keeps its ADR-020 default. The remaining operational
 * knobs (retry-after, polling, wallet back-off) keep their lenient defaults.
 * Environment variables override the file for drills.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DEFAULT_DISPATCH_BOUNDS,
  DEFAULT_MEMORY_BUDGET_ITEMS,
  DispatchConfigError,
  resolveDispatchQueueConfigFromDocument,
  type DispatchQueueBounds,
} from '../../src/schemas/dispatch.ts'

export { DispatchConfigError }

export interface DispatchConfig {
  bounds: DispatchQueueBounds
  memoryBudgetItems: number
  /** Retry-After advertised with 503 Overloaded, in seconds. */
  overloadedRetryAfterSeconds: number
  /** Upper bound for client polling while degraded, in ms. */
  pollingIntervalMs: number
  wallet: {
    maxRequests: number
    windowMs: number
    baseBackoffMs: number
    maxBackoffMs: number
    maxLevel: number
    escalationWindowMs: number
  }
}

export const DEFAULT_DISPATCH_CONFIG: DispatchConfig = {
  bounds: { ...DEFAULT_DISPATCH_BOUNDS },
  memoryBudgetItems: DEFAULT_MEMORY_BUDGET_ITEMS,
  overloadedRetryAfterSeconds: 5,
  pollingIntervalMs: 5_000,
  wallet: {
    maxRequests: 12,
    windowMs: 60_000,
    baseBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    maxLevel: 5,
    escalationWindowMs: 10 * 60_000,
  },
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

// Resolve from cwd (the repo root for `npm test` and `npm start`). Some bundler
// transforms give import.meta.url a non-file scheme, so it is deliberately not
// used here. A missing file simply falls back to the ADR-020 defaults.
const defaultConfigPath = resolve(process.cwd(), 'public/config.json')

function readConfigDocument(configPath: string): unknown {
  let text: string
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (err) {
    // No config file (e.g. an API-only deployment): ADR-020 defaults apply.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new DispatchConfigError(configPath, [{ path: '', message: `is not valid JSON (${(err as Error).message})` }])
  }
}

/**
 * Load the `dispatch` block from public/config.json, merging it over defaults.
 * A missing file falls back to the ADR-020 defaults. Malformed JSON or an
 * invalid bound throws `DispatchConfigError` so boot fails loudly.
 */
export function loadDispatchConfig(configPath: string = defaultConfigPath): DispatchConfig {
  const config: DispatchConfig = {
    bounds: { ...DEFAULT_DISPATCH_CONFIG.bounds },
    memoryBudgetItems: DEFAULT_DISPATCH_CONFIG.memoryBudgetItems,
    overloadedRetryAfterSeconds: DEFAULT_DISPATCH_CONFIG.overloadedRetryAfterSeconds,
    pollingIntervalMs: DEFAULT_DISPATCH_CONFIG.pollingIntervalMs,
    wallet: { ...DEFAULT_DISPATCH_CONFIG.wallet },
  }

  const document = readConfigDocument(configPath)
  const queue = resolveDispatchQueueConfigFromDocument(document, configPath)
  config.bounds = queue.bounds
  config.memoryBudgetItems = queue.memoryBudgetItems

  const section = (document as Record<string, unknown>).dispatch
  const raw = section && typeof section === 'object' ? (section as Record<string, unknown>) : {}
  config.overloadedRetryAfterSeconds = positiveInt(raw.overloadedRetryAfterSeconds, config.overloadedRetryAfterSeconds)
  config.pollingIntervalMs = positiveInt(raw.pollingIntervalMs, config.pollingIntervalMs)

  const wallet = raw.wallet && typeof raw.wallet === 'object' ? (raw.wallet as Record<string, unknown>) : {}
  config.wallet = {
    maxRequests: positiveInt(wallet.maxRequests, config.wallet.maxRequests),
    windowMs: positiveInt(wallet.windowMs, config.wallet.windowMs),
    baseBackoffMs: positiveInt(wallet.baseBackoffMs, config.wallet.baseBackoffMs),
    maxBackoffMs: positiveInt(wallet.maxBackoffMs, config.wallet.maxBackoffMs),
    maxLevel: positiveInt(wallet.maxLevel, config.wallet.maxLevel),
    escalationWindowMs: positiveInt(wallet.escalationWindowMs, config.wallet.escalationWindowMs),
  }

  // Environment overrides support chaos drills without editing checked-in config.
  if (process.env.DISPATCH_MEMORY_BUDGET) {
    const budget = Number(process.env.DISPATCH_MEMORY_BUDGET)
    if (!Number.isInteger(budget) || budget <= 0) {
      throw new DispatchConfigError('DISPATCH_MEMORY_BUDGET', [{ path: 'DISPATCH_MEMORY_BUDGET', message: 'must be a positive integer' }])
    }
    config.memoryBudgetItems = budget
  }
  if (process.env.DISPATCH_OVERLOAD_RETRY_AFTER_SECONDS) {
    config.overloadedRetryAfterSeconds = positiveInt(
      Number(process.env.DISPATCH_OVERLOAD_RETRY_AFTER_SECONDS),
      config.overloadedRetryAfterSeconds,
    )
  }
  if (process.env.DISPATCH_WALLET_MAX_REQUESTS) {
    config.wallet.maxRequests = positiveInt(Number(process.env.DISPATCH_WALLET_MAX_REQUESTS), config.wallet.maxRequests)
  }

  return config
}
