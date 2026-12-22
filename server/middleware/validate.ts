/**
 * Reusable request validation (#1078).
 *
 *   router.post('/', validate({ body: createIncidentSchema }), (req, res) => {
 *     const input = validated(req).body // typed, parsed and defaulted
 *   })
 *
 * A failed parse ends the request with the shared body from
 * server/schemas/common.ts. The status is 400 unless the route's documented
 * contract says otherwise: the incident, sync-flush and events surfaces were
 * published (swagger.json, GraphQL `ValidationError`) and consumed (the SOS
 * offline queue drops entries on 422) with 422, so they pass `{ status: 422 }`.
 *
 * When a check has to run after another guard (a 503 kill switch, the
 * plaintext-key refusal), call {@link parseOrReject} inside the handler instead.
 */
import type { NextFunction, Request, Response } from 'express'
import type { z } from 'zod'
import { issuesOf, validationBody, VALIDATION_FAILED, type ValidationIssue } from '../schemas/common.ts'

type Source = 'body' | 'query' | 'params'

export interface ValidateSchemas {
  body?: z.ZodTypeAny
  query?: z.ZodTypeAny
  params?: z.ZodTypeAny
}

export interface ValidateOptions {
  /** HTTP status for a failed parse. Default 400. */
  status?: number
  /** `error` code in the response body. Default `validation_failed`. */
  error?: string
}

export interface ValidatedRequest {
  body?: unknown
  query?: unknown
  params?: unknown
}

const VALIDATED = Symbol.for('helphone.validated')

/** The parsed values a {@link validate} middleware attached to this request. */
export function validated<T extends ValidatedRequest = Record<Source, any>>(req: Request): T {
  return ((req as unknown as Record<symbol, unknown>)[VALIDATED] ?? {}) as T
}

export function sendValidationError(
  res: Response,
  issues: ValidationIssue[],
  { status = 400, error = VALIDATION_FAILED }: ValidateOptions = {},
): Response {
  return res.status(status).json(validationBody(issues, error))
}

/**
 * Parses `value` with `schema`. On failure the error response is sent and
 * `undefined` is returned, so handlers read as
 * `const input = parseOrReject(...); if (!input) return`.
 */
export function parseOrReject<S extends z.ZodTypeAny>(
  res: Response,
  schema: S,
  value: unknown,
  options: ValidateOptions & { root?: Source } = {},
): { data: z.output<S> } | undefined {
  const parsed = schema.safeParse(value)
  if (parsed.success) return { data: parsed.data }
  sendValidationError(res, issuesOf(parsed.error, options.root ?? 'body'), options)
  return undefined
}

export function validate(schemas: ValidateSchemas, options: ValidateOptions = {}) {
  const sources = (['params', 'query', 'body'] as const).filter((source) => schemas[source])
  return function validateRequest(req: Request, res: Response, next: NextFunction): void {
    const out: ValidatedRequest = {}
    const issues: ValidationIssue[] = []
    for (const source of sources) {
      const parsed = schemas[source]!.safeParse(req[source] ?? (source === 'body' ? {} : undefined))
      if (parsed.success) out[source] = parsed.data
      else issues.push(...issuesOf(parsed.error, source))
    }
    if (issues.length > 0) {
      sendValidationError(res, issues, options)
      return
    }
    ;(req as unknown as Record<symbol, unknown>)[VALIDATED] = out
    next()
  }
}
