/**
 * Single typed source of truth for the ADR-020 dispatch queue bounds (#1077).
 *
 * `src/lib/dispatchQueue.ts` (the queue both sides run) and
 * `server/lib/dispatchConfig.ts` (the server's view of `public/config.json`)
 * both import the defaults and the validator from here, so a client-side bound
 * and a server-side bound cannot drift apart.
 *
 * Validation is strict: a bound that is present but malformed fails with a
 * typed `DispatchConfigError` instead of silently falling back to a default.
 * An absent key keeps its ADR-020 default.
 */

import { z } from 'zod'

/** The four ADR-020 message-type tiers, P0..P3. Never identity-derived. */
export const DISPATCH_PRIORITIES = ['critical', 'high', 'normal', 'low'] as const
export type DispatchPriority = (typeof DISPATCH_PRIORITIES)[number]

/** No identity fields are accepted here. Keys are the four message-type tiers. */
export type DispatchQueueBounds = Record<DispatchPriority, number>

/** ADR-020 §Option B. P0 is unbounded; the other bounds are configurable. */
export const DEFAULT_DISPATCH_BOUNDS: Readonly<DispatchQueueBounds> = Object.freeze({
  critical: Number.POSITIVE_INFINITY,
  high: 10_000,
  normal: 5_000,
  low: 1_000,
})

/** 10k + 5k + 1k bounded entries plus headroom for the unbounded P0 tier. */
export const DEFAULT_MEMORY_BUDGET_ITEMS = 17_000

const positiveBound = z
  .number({ invalid_type_error: 'must be a number' })
  .int('must be an integer')
  .positive('must be greater than 0')

/**
 * Shape of `public/config.json → dispatch.bounds`. JSON cannot encode
 * Infinity, so P0 is written as `0` (or `null`, or left out) and means
 * "unbounded". Any other P0 value is rejected: ADR-020 never sheds P0.
 * Unknown keys are rejected so a typo such as `"hgih"` cannot be ignored.
 */
export const dispatchBoundsConfigSchema = z
  .object({
    critical: z
      .union([z.literal(0), z.null()], {
        errorMap: () => ({ message: 'P0 (critical) is never bounded; use 0, null, or omit it' }),
      })
      .optional(),
    high: positiveBound.optional(),
    normal: positiveBound.optional(),
    low: positiveBound.optional(),
  })
  .strict()

export type DispatchBoundsConfig = z.infer<typeof dispatchBoundsConfigSchema>

/**
 * The bounds-related keys of `public/config.json → dispatch`. Other keys in that
 * block (owner, note, wallet, …) pass through untouched.
 */
export const dispatchQueueConfigSchema = z
  .object({
    bounds: dispatchBoundsConfigSchema.optional(),
    memoryBudgetItems: positiveBound.optional(),
  })
  .passthrough()

export interface DispatchConfigIssue {
  path: string
  message: string
}

/** Thrown at boot when `dispatch.bounds` (or the memory budget) is invalid. */
export class DispatchConfigError extends Error {
  readonly code = 'DISPATCH_CONFIG_INVALID'
  readonly issues: DispatchConfigIssue[]

  constructor(source: string, issues: DispatchConfigIssue[]) {
    super(
      `Invalid dispatch config in ${source}: ` +
        issues.map((issue) => `${issue.path || '(root)'} ${issue.message}`).join('; '),
    )
    this.name = 'DispatchConfigError'
    this.issues = issues
  }
}

export interface ResolvedDispatchQueueConfig {
  bounds: DispatchQueueBounds
  memoryBudgetItems: number
}

function issuesOf(error: z.ZodError, prefix: string): DispatchConfigIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path].filter((part) => part !== '').join('.'),
    message: issue.message,
  }))
}

/**
 * Validate a `dispatch` block from `public/config.json` and resolve it against
 * the ADR-020 defaults. `section` may be undefined (no dispatch block): the
 * defaults apply. Anything present but invalid throws `DispatchConfigError`.
 */
export function resolveDispatchQueueConfig(
  section: unknown,
  source = 'public/config.json',
): ResolvedDispatchQueueConfig {
  if (section === undefined) {
    return { bounds: { ...DEFAULT_DISPATCH_BOUNDS }, memoryBudgetItems: DEFAULT_MEMORY_BUDGET_ITEMS }
  }
  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    throw new DispatchConfigError(source, [{ path: 'dispatch', message: 'must be an object' }])
  }

  const parsed = dispatchQueueConfigSchema.safeParse(section)
  if (!parsed.success) throw new DispatchConfigError(source, issuesOf(parsed.error, 'dispatch'))

  const bounds = parsed.data.bounds ?? {}
  return {
    bounds: {
      critical: Number.POSITIVE_INFINITY,
      high: bounds.high ?? DEFAULT_DISPATCH_BOUNDS.high,
      normal: bounds.normal ?? DEFAULT_DISPATCH_BOUNDS.normal,
      low: bounds.low ?? DEFAULT_DISPATCH_BOUNDS.low,
    },
    memoryBudgetItems: parsed.data.memoryBudgetItems ?? DEFAULT_MEMORY_BUDGET_ITEMS,
  }
}

/**
 * Resolve the dispatch config from a whole parsed `public/config.json`
 * document. Used by the server at boot and by clients that fetch
 * `/config.json`, so both sides go through the same code.
 */
export function resolveDispatchQueueConfigFromDocument(
  document: unknown,
  source = 'public/config.json',
): ResolvedDispatchQueueConfig {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new DispatchConfigError(source, [{ path: '', message: 'config document must be a JSON object' }])
  }
  return resolveDispatchQueueConfig((document as Record<string, unknown>).dispatch, source)
}

/**
 * JSON-safe form of resolved bounds, in the same shape as `public/config.json`
 * (P0 as `0` = unbounded). Used by diagnostics so the client and the server
 * report byte-identical bounds.
 */
export function toDispatchBoundsConfig(bounds: DispatchQueueBounds): DispatchQueueBounds {
  return {
    critical: Number.isFinite(bounds.critical) ? bounds.critical : 0,
    high: bounds.high,
    normal: bounds.normal,
    low: bounds.low,
  }
}
