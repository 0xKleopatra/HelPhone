/**
 * Dispatch envelope shared by client and server.
 *
 * ADR-020 §Decision 1: the tier comes from the message type and its declared
 * severity only. No variant carries identity fields into the tier mapping.
 */

import type { DispatchPriority } from '../lib/dispatchQueue'

/** Message types handled by server/routes/dispatch.ts (ADR-020 Option B). */
export const DISPATCH_MESSAGE_TYPES = ['RqCreated', 'LocUpd', 'OfferMade', 'OfferAccepted', 'StatusChange'] as const
export type DispatchMessageType = (typeof DISPATCH_MESSAGE_TYPES)[number]

/** `severity` exists only on the variant that legitimately carries it. */
export type DispatchEnvelope =
  | { type: 'RqCreated'; severity?: string }
  | { type: 'LocUpd' }
  | { type: 'OfferMade' }
  | { type: 'OfferAccepted' }
  | { type: 'StatusChange' }

/** RqCreated severities treated as life-critical (P0) / urgent (P1). */
const CRITICAL_SEVERITIES = new Set(['medical', 'danger', 'critical'])
const URGENT_SEVERITIES = new Set(['lost', 'fallen', 'urgent', 'high'])

/** Adding a variant without a case here fails `npm run typecheck`. */
export function priorityForEnvelope(envelope: DispatchEnvelope): DispatchPriority {
  switch (envelope.type) {
    case 'RqCreated': {
      const severity = envelope.severity?.trim().toLowerCase() ?? ''
      if (CRITICAL_SEVERITIES.has(severity)) return 'critical'
      if (URGENT_SEVERITIES.has(severity)) return 'high'
      return 'normal'
    }
    case 'LocUpd':
      return 'low'
    case 'OfferAccepted':
      return 'high'
    case 'OfferMade':
    case 'StatusChange':
      return 'normal'
    default: {
      const unhandled: never = envelope
      return unhandled
    }
  }
}
