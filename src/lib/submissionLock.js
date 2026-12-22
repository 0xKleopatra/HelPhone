// Single-submitter coordination for checkpoint outbox rows.
//
// The live tab and a replay path (e.g. a service worker or an "online" event
// handler) must never submit the same dispatch concurrently. Cross-context
// mutual exclusion uses the Web Locks API (`navigator.locks`), which is
// automatically released if the holding context crashes. In environments
// without Web Locks we fall back to an in-memory lease with an expiry so a
// crashed holder cannot deadlock the outbox forever.

export const DEFAULT_LOCK_LEASE_MS = 120_000;
export const MEMORY_LOCK_POLL_MS = 10;
export const LOCK_PREFIX = 'helphone:submission:';

const memoryLocks = new Map();

/**
 * Try to take an in-memory lease for `key`.
 * Returns a release function, or null if another live holder owns the lease.
 */
export function tryAcquireMemoryLease(key, { leaseMs = DEFAULT_LOCK_LEASE_MS, now = () => Date.now() } = {}) {
  const at = now();
  const existing = memoryLocks.get(key);
  if (existing && existing.expiresAt > at) return null;

  const token = Symbol(key);
  memoryLocks.set(key, { token, expiresAt: at + Math.max(1, Number(leaseMs) || DEFAULT_LOCK_LEASE_MS) });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = memoryLocks.get(key);
    if (current && current.token === token) memoryLocks.delete(key);
  };
}

export function isMemoryLockHeld(key, { now = () => Date.now() } = {}) {
  const existing = memoryLocks.get(key);
  return !!existing && existing.expiresAt > now();
}

export function __resetMemoryLocks() {
  memoryLocks.clear();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Run `task` while holding the exclusive submission lock for `key`.
 *
 * With Web Locks the callback form holds the lock for the entire async task
 * and the browser releases it automatically if the context dies. Without Web
 * Locks, an in-memory lease is used; when `ifAvailable` is false, callers wait
 * for the lease to be released (or to expire) before running.
 *
 * @param {string} key  Idempotency key (or dispatch UUID) being serialized.
 * @param {() => Promise<any>} task
 * @param {object} [options]
 * @param {object} [options.locks]        Web Locks implementation (defaults to navigator.locks)
 * @param {boolean} [options.ifAvailable] When true, return `{ acquired: false }` instead of waiting
 * @param {number} [options.leaseMs]      Memory-fallback lease duration
 * @param {() => number} [options.now]
 * @returns {Promise<{ acquired: boolean, value: any }>}
 */
export async function withSubmissionLock(key, task, options = {}) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('Submission lock key is required');
  }
  if (typeof task !== 'function') {
    throw new Error('Submission lock task must be a function');
  }

  const {
    locks = typeof navigator !== 'undefined' ? navigator.locks : undefined,
    ifAvailable = false,
    leaseMs = DEFAULT_LOCK_LEASE_MS,
    now = () => Date.now(),
  } = options;

  const lockName = `${LOCK_PREFIX}${key}`;

  if (locks && typeof locks.request === 'function') {
    let acquired = false;
    const locked = Symbol('submission-lock-held');
    const requestOptions = { mode: 'exclusive' };
    if (ifAvailable) requestOptions.ifAvailable = true;

    const value = await locks.request(lockName, requestOptions, async (lock) => {
      if (ifAvailable && !lock) return locked;
      acquired = true;
      return await task();
    });

    if (ifAvailable && !acquired) return { acquired: false, value: undefined };
    if (value === locked) return { acquired: false, value: undefined };
    return { acquired: true, value };
  }

  // Fallback: in-memory lease (single JS context only).
  let release = tryAcquireMemoryLease(key, { leaseMs, now });
  if (!release && !ifAvailable) {
    const waitUntil = Date.now() + Math.max(1, Number(leaseMs) || DEFAULT_LOCK_LEASE_MS);
    while (!release && Date.now() < waitUntil) {
      await sleep(MEMORY_LOCK_POLL_MS);
      release = tryAcquireMemoryLease(key, { leaseMs, now });
    }
  }
  if (!release) return { acquired: false, value: undefined };

  try {
    const value = await task();
    return { acquired: true, value };
  } finally {
    release();
  }
}
