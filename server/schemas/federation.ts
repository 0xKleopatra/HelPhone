/**
 * Federation REST schemas (#1078).
 *
 * Only the *shape* of inbound bodies is checked here. Signature, trust-bundle
 * and revocation checks stay in `authorizeInbound` (server/routes/federation.ts):
 * `/dispatch` and `/ack` deliberately run unauthenticated envelopes through it
 * so rejected envelopes are still recorded in history as tamper evidence, and
 * a 400 from this layer would skip that audit trail.
 */
import { z } from 'zod'
import { nonEmptyString } from './common.ts'

export const trustBundleGossipSchema = z.object({
  trustBundle: z
    .object({
      instanceId: nonEmptyString,
      rotationCounter: z.number().optional(),
    })
    .passthrough(),
})

function envelopeOfType(payloadType: string) {
  return z.object({
    envelope: z
      .object({ payloadType: z.literal(payloadType) })
      .passthrough(),
  })
}

export const crdtDeltaEnvelopeSchema = envelopeOfType('crdt_delta')
export const overloadEnvelopeSchema = envelopeOfType('overload')

export const settlementSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('issue'),
      incidentId: nonEmptyString,
      debtorInstance: nonEmptyString,
      creditorInstance: nonEmptyString,
      stroops: z.coerce.number().positive(),
    })
    .passthrough(),
  z
    .object({
      action: z.literal('net'),
      debtorInstance: z.string().optional(),
      creditorInstance: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      action: z.literal('escalate_default'),
      iouId: z.string().optional(),
      defaultReason: z.string().optional(),
    })
    .passthrough(),
])

export const revokeIdentitySchema = z.object({
  identity: nonEmptyString,
})
