/**
 * Dispatch REST schemas (#1078): incident assignment/ack, hardware SOS
 * intake, responder key registry, sealed payload relay and federated
 * dispatch origination.
 *
 * `assignSchema` and `ackSchema` are tracked by scripts/schema-contract-drift.js
 * against the GraphQL `AssignResponderInput`; keep one field per line.
 */
import { z } from 'zod'
import { clampedIntQuery, optionalQueryString } from './common.ts'
import { locationSchema } from './request.ts'

export const assignSchema = z.object({
  responderId: z.string().min(1),
  expectedVersion: z.number().int().positive().optional(),
})

export const ackSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
})

// ── Hardware SOS intake (#941) ──────────────────────────────────────────────
/** The key is the client's 10 s bucket: sos-<bucket>. */
export const SOS_KEY_RE = /^sos-(\d{1,15})$/

export const sosIntakeSchema = z.object({
  idempotencyKey: z.string().regex(SOS_KEY_RE),
  source: z.string().max(32).optional(),
  force: z.boolean().default(false),
  location: locationSchema.optional(),
})

// ── Encrypted payload relay ─────────────────────────────────────────────────
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const WALLET_RE = /^[A-Za-z0-9_]{8,64}$/
export const PUBLIC_KEY_RE = /^04[0-9a-fA-F]{128}$/

/** Trimmed string, or '' for anything that is not a string (so the regex reports it). */
const trimmedString = z.unknown().transform((raw) => (typeof raw === 'string' ? raw.trim() : ''))

export const keyRegistrationSchema = z.object({
  wallet: trimmedString.pipe(z.string().regex(WALLET_RE, 'A valid wallet address is required.')),
  publicKey: trimmedString.pipe(
    z.string().regex(PUBLIC_KEY_RE, 'publicKey must be an uncompressed P-256 point (04 + 128 hex).'),
  ),
})

export const payloadParamsSchema = z.object({
  requestId: z.string().regex(REQUEST_ID_RE, 'requestId must be a positive integer.'),
})

// ── Incident list ───────────────────────────────────────────────────────────
export const incidentListQuerySchema = z.object({
  slice: optionalQueryString,
  limit: clampedIntQuery(1, 100, 20),
  cursor: optionalQueryString,
})

// ── Federated dispatch (ISP-144) ────────────────────────────────────────────
/** Accepts both the camelCase and the legacy snake_case spellings. */
export const federatedOriginateSchema = z
  .object({
    incident_id: z.string().optional(),
    incidentId: z.string().optional(),
    responder: z.string().optional(),
    target_instance: z.string().optional(),
    targetInstance: z.string().optional(),
  })
  .passthrough()
  .superRefine((body, ctx) => {
    if (!(body.incident_id || body.incidentId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['incident_id'], message: 'incident_id is required' })
    } else if (!body.responder) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['responder'], message: 'responder is required' })
    }
  })
  .transform((body) => ({
    incidentId: (body.incident_id || body.incidentId) as string,
    responder: body.responder as string,
    targetInstance: body.target_instance || body.targetInstance || undefined,
  }))

export const federatedAckSchema = z
  .object({
    incidentId: z.string().optional(),
    incident_id: z.string().optional(),
    responder: z.string().optional(),
    sourceInstance: z.string().optional(),
  })
  .passthrough()
  .refine((body) => Boolean(body.incidentId || body.incident_id), {
    path: ['incidentId'],
    message: 'incidentId is required',
  })
  .transform((body) => ({
    incidentId: (body.incidentId || body.incident_id) as string,
    responder: body.responder,
    sourceInstance: body.sourceInstance,
  }))

// ── Audit beacons ───────────────────────────────────────────────────────────
export const auditSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('disclosure_consent'),
    step: z.coerce.number().catch(0),
    scope: z.unknown().transform((raw) => (typeof raw === 'string' ? raw : 'unknown')),
  }),
])

