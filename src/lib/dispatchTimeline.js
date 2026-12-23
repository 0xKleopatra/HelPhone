const STORAGE_KEY = 'hp_dispatch_timeline_v1'
const MAX_TIMELINE_EVENTS = 500
const localQueues = new Map()

function randomBytes(length) {
  const bytes = new Uint8Array(length)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
    return bytes
  }
  throw new Error('Secure randomness is required to create a dispatch mutation ID')
}

export function createUuidV7(now = Date.now()) {
  const timestamp = Math.max(0, Math.min(Number(now), 0xffffffffffff))
  const bytes = randomBytes(16)
  let time = timestamp
  for (let index = 5; index >= 0; index--) {
    bytes[index] = time & 0xff
    time = Math.floor(time / 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function readEvents() {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(stored) ? stored : []
  } catch {
    return []
  }
}

function writeEvents(events) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(events.slice(-MAX_TIMELINE_EVENTS)))
  } catch {
    // Telemetry is best effort; a storage quota/private-mode issue must not block dispatch.
  }
}

function appendEvent(event) {
  const events = readEvents()
  events.push(event)
  writeEvents(events)
}

function updateEvent(mutationId, changes) {
  const events = readEvents()
  const index = events.findLastIndex(event => event.mutationId === mutationId)
  if (index < 0) return
  events[index] = { ...events[index], ...changes }
  writeEvents(events)
}

function withLocalLock(name, callback) {
  const previous = localQueues.get(name) || Promise.resolve()
  const current = previous.catch(() => {}).then(callback)
  const queued = current.then(() => undefined, () => undefined).finally(() => {
    if (localQueues.get(name) === queued) localQueues.delete(name)
  })
  localQueues.set(name, queued)
  return current
}

async function withMutationLock(incidentId, locks, callback) {
  const name = `hp-dispatch:${incidentId}`
  if (locks?.request) {
    return locks.request(name, { mode: 'exclusive' }, () => callback('web-lock'))
  }
  return withLocalLock(name, () => callback('tab-only'))
}

export function getDispatchTimeline(incidentId) {
  const events = readEvents()
  return incidentId == null
    ? events
    : events.filter(event => event.incidentId === String(incidentId))
}

/**
 * Serialize same-incident writes in one origin and record privacy-minimized
 * client-side correlation metadata. This does not make the Soroban contract
 * idempotent; chain-level enforcement requires a contract upgrade.
 */
export async function executeDispatchMutation({
  incidentId,
  operation,
  yjsClockAtIssue = null,
  resolveIncidentId,
  execute,
  locks = globalThis.navigator?.locks,
}) {
  if (incidentId == null || String(incidentId).length === 0) {
    throw new TypeError('incidentId is required')
  }
  if (typeof operation !== 'string' || !operation || typeof execute !== 'function') {
    throw new TypeError('operation and execute callback are required')
  }

  const normalizedIncidentId = String(incidentId)
  return withMutationLock(normalizedIncidentId, locks, async coordination => {
    const mutationId = createUuidV7()
    const previousSeq = getDispatchTimeline(normalizedIncidentId)
      .reduce((max, event) => Math.max(max, Number(event.causalSeq) || 0), 0)
    const causalSeq = previousSeq + 1
    const event = {
      incidentId: normalizedIncidentId,
      mutationId,
      causalSeq,
      operation,
      yjsClockAtIssue: Number.isSafeInteger(yjsClockAtIssue) ? yjsClockAtIssue : null,
      clientOccurredAt: new Date().toISOString(),
      state: 'pending',
      coordination,
      chainTxHash: null,
    }
    appendEvent(event)

    try {
      const result = await execute({ mutationId, causalSeq, yjsClockAtIssue: event.yjsClockAtIssue })
      const resolvedIncidentId = typeof resolveIncidentId === 'function'
        ? resolveIncidentId(result)
        : normalizedIncidentId
      updateEvent(mutationId, {
        incidentId: resolvedIncidentId == null ? normalizedIncidentId : String(resolvedIncidentId),
        state: 'confirmed',
        chainTxHash: result?.hash || null,
        confirmedAt: new Date().toISOString(),
      })
      return result
    } catch (error) {
      updateEvent(mutationId, {
        state: 'uncertain',
        failureAt: new Date().toISOString(),
        // A dropped response can follow a committed chain transaction.
        outcomeMayHaveCommitted: true,
      })
      throw error
    }
  })
}