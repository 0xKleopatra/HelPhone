/**
 * History REST schemas (#1078, #1079).
 *
 * Every history list pages with an opaque keyset cursor (see
 * server/lib/keysetPage.ts). An absent or empty cursor means the first page;
 * a present but undecodable one is rejected rather than silently restarting,
 * which would make a client loop forever.
 */
import { z } from 'zod'
import { clampedIntQuery, optionalQueryString } from './common.ts'

export const HISTORY_DEFAULT_LIMIT = 50
export const HISTORY_MAX_LIMIT = 500

/** Raw cursor query value. Decoding is done by the paginator's codec. */
export const historyCursorParam = z
  .unknown()
  .refine((raw) => raw === undefined || typeof raw === 'string', { message: 'cursor must be a string' })
  .transform((raw) => (raw === undefined || raw === '' ? undefined : (raw as string)))

export const historyListQuerySchema = z
  .object({
    cursor: historyCursorParam,
    limit: clampedIntQuery(1, HISTORY_MAX_LIMIT, HISTORY_DEFAULT_LIMIT),
  })
  .passthrough()

export const historyEventsQuerySchema = z
  .object({
    cursor: historyCursorParam,
    limit: clampedIntQuery(1, HISTORY_MAX_LIMIT, HISTORY_DEFAULT_LIMIT),
    type: optionalQueryString,
    origin_instance: optionalQueryString,
    custody_marker: optionalQueryString,
    include_foreign: z
      .unknown()
      .transform((raw) => (typeof raw === 'string' ? raw : 'true')),
  })
  .passthrough()

export const historyRequestParamsSchema = z.object({
  requestId: z.string().min(1),
})
