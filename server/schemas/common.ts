/**
 * Shared REST validation primitives (#1078).
 *
 * Every resource schema in server/schemas/ is built from these pieces, and
 * every route reports a failed parse through {@link validationBody}, so an
 * invalid payload gets the same response body on every route:
 *
 *   { success: false, error: 'validation_failed', issues: [{ path, message }] }
 *
 * `error` may carry a more specific code where a client already depends on
 * one (for example `invalid_since_vector`); the shape never changes.
 *
 * This file is loaded by `node --experimental-strip-types`: keep it to
 * erasable TypeScript (no enums, no parameter properties).
 */
import { z } from 'zod'

export interface ValidationIssue {
  path: string
  message: string
}

export interface ValidationErrorBody {
  success: false
  error: string
  issues: ValidationIssue[]
}

export const VALIDATION_FAILED = 'validation_failed'

/** Flattens a ZodError into the `{ path, message }` list used by REST and GraphQL. */
export function issuesOf(error: z.ZodError, root = 'body'): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || root,
    message: issue.message,
  }))
}

export function validationBody(issues: ValidationIssue[], error = VALIDATION_FAILED): ValidationErrorBody {
  return { success: false, error, issues }
}

// ── Reusable field schemas ──────────────────────────────────────────────────

export const latitudeSchema = z.number().min(-90).max(90)
export const longitudeSchema = z.number().min(-180).max(180)

/** A WGS84 point; stored as `location` on incidents and SOS intake. */
export const geoPointSchema = z.object({
  lat: latitudeSchema,
  lng: longitudeSchema,
})

/** A string that is present and not empty. */
export const nonEmptyString = z.string().min(1)

/**
 * Optional query-string integer, clamped into [min, max] with a fallback for
 * absent or non-numeric values. Clamping (not rejecting) is the documented
 * behaviour of every `limit` parameter, so this never fails.
 */
export function clampedIntQuery(min: number, max: number, fallback: number) {
  return z
    .unknown()
    .transform((raw) => {
      const parsed = typeof raw === 'string' ? parseInt(raw, 10) : typeof raw === 'number' ? raw : NaN
      const value = Number.isFinite(parsed) && parsed !== 0 ? parsed : fallback
      return Math.min(max, Math.max(min, Math.trunc(value)))
    })
}

/** Optional single-value query-string parameter; arrays and objects are treated as absent. */
export const optionalQueryString = z
  .unknown()
  .transform((raw) => (typeof raw === 'string' ? raw : undefined))
