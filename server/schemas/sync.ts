/**
 * Offline sync / CRDT REST schemas (#1078).
 *
 * `flushSchema` is tracked by scripts/schema-contract-drift.js against the
 * GraphQL `SyncFlushInput`; keep one field per line.
 */
import { z } from 'zod'
import { clampedIntQuery } from './common.ts'

export const flushSchema = z.object({
  incidentId: z.string().min(1),
  baseVersion: z.number().int().positive(),
  patch: z.record(z.unknown()),
})

/**
 * One CRDT operation. `POST /api/sync` is lenient by design: operations that
 * fail this schema are skipped, not rejected, so one bad op from an old client
 * cannot block a whole offline outbox.
 */
export const crdtOperationSchema = z
  .object({
    actor: z.string(),
    counter: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .passthrough()

/** `POST /api/sync` body. Wrong-typed optional fields are treated as absent. */
export const syncPushSchema = z
  .object({
    operations: z.array(z.unknown()).catch([]),
    zone: z.string().optional().catch(undefined),
    epoch: z.number().optional().catch(undefined),
    vectorClock: z.record(z.unknown()).optional().catch(undefined),
  })
  .catch({ operations: [], zone: undefined, epoch: undefined, vectorClock: undefined })

/** A peer operation only needs an actor; the CRDT store rejects the rest. */
export const peerOperationSchema = z.object({ actor: z.string() }).passthrough()

export const peerDeltaSchema = z
  .object({
    peerInstance: z.unknown().transform((raw) => (raw ? String(raw) : 'peer')),
    operations: z.array(z.unknown()).catch([]),
    vectorClock: z.record(z.unknown()).optional().catch(undefined),
  })
  .catch({ peerInstance: 'peer', operations: [], vectorClock: undefined })

export const DEFAULT_DELTA_PAGE_LIMIT = 500
export const MAX_DELTA_PAGE_LIMIT = 1000

/**
 * A vector clock: non-empty actor keys mapped to non-negative safe integers.
 * Same rule as `isValidVector` in src/lib/syncIntegrity.js.
 */
export const vectorClockSchema = z.record(
  z.string().min(1),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
)

/**
 * `since_vector` is a JSON-encoded vector clock. Absent means "from zero";
 * anything else that is not a valid vector is a 400.
 */
export const sinceVectorSchema = z
  .unknown()
  .transform((raw, ctx) => {
    if (raw === undefined) return {} as Record<string, number>
    if (typeof raw === 'string') {
      try {
        const parsed = vectorClockSchema.safeParse(JSON.parse(raw))
        if (parsed.success) return parsed.data
      } catch {
        // fall through to the issue below
      }
    }
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'since_vector must be a JSON vector clock' })
    return z.NEVER
  })

export function deltasQuerySchema(defaultLimit = DEFAULT_DELTA_PAGE_LIMIT, maxLimit = MAX_DELTA_PAGE_LIMIT) {
  return z.object({
    since_vector: sinceVectorSchema,
    limit: clampedIntQuery(1, maxLimit, defaultLimit),
  })
}
