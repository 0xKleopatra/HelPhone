import { describe, expect, it } from 'vitest'
import { DISPATCH_MESSAGE_TYPES, priorityForEnvelope } from '../src/types/dispatch'
import { priorityForMessage } from '../server/middleware/dispatchPriority'

describe('dispatch envelope', () => {
  it('gives every message type the same tier on client and server', () => {
    for (const type of DISPATCH_MESSAGE_TYPES) {
      expect(priorityForMessage(type)).toBe(priorityForEnvelope({ type }))
    }
  })

  it('uses severity only on RqCreated', () => {
    expect(priorityForEnvelope({ type: 'RqCreated', severity: ' Medical ' })).toBe('critical')
    expect(priorityForEnvelope({ type: 'RqCreated', severity: 'lost' })).toBe('high')
    expect(priorityForMessage('LocUpd', 'medical')).toBe('low')
  })

  it('keeps the fallbacks for messages without a known type', () => {
    expect(priorityForMessage('', 'danger')).toBe('critical')
    expect(priorityForMessage('Unknown', 'p3')).toBe('low')
  })
})
