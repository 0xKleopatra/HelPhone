// Horizon finality watcher.
//
// Stellar Expert deep links must only be rendered once a transaction has
// reached ledger finality. Soroban RPC `getTransaction` SUCCESS is one signal;
// Horizon `GET /transactions/{hash}` is the canonical confirmation used by the
// UI before exposing an explorer link.
//
// All dependencies are injectable so the module can be unit-tested without a
// network and reused from a service-worker-like context.

export const NETWORK_HORIZON_URLS = Object.freeze({
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
});

export const HORIZON_POLL_INTERVAL_MS = 1500;
export const HORIZON_FINALITY_TIMEOUT_MS = 60_000;

const TX_HASH_RE = /^[0-9a-f]{64}$/i;

export function isValidTxHash(hash) {
  return typeof hash === 'string' && TX_HASH_RE.test(hash.trim());
}

export function normalizeTxHash(hash) {
  if (!isValidTxHash(hash)) {
    throw new Error('Invalid Stellar transaction hash');
  }
  return hash.trim().toLowerCase();
}

export function horizonUrlFor(network = 'testnet') {
  const key = String(network || 'testnet').toLowerCase();
  if (key === 'mainnet' || key === 'public') return NETWORK_HORIZON_URLS.mainnet;
  return NETWORK_HORIZON_URLS.testnet;
}

export function isFinalizedResult(result) {
  const ledger = Number(result?.ledger);
  return (result?.status === 'success' || result?.status === 'failed') &&
    result?.ledger !== null && result?.ledger !== undefined &&
    Number.isFinite(ledger) && ledger >= 0;
}

function normalizeLedger(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

/**
 * Fetch one transaction from Horizon.
 *
 * Always resolves (never throws) with a normalized result:
 *   { status: 'success', hash, ledger, successful: true }
 *   { status: 'failed',  hash, ledger, successful: false }
 *   { status: 'not_found', hash }
 *   { status: 'error' | 'pending' | 'invalid', hash, error? }
 */
export async function fetchHorizonTransaction(hash, {
  fetchImpl = globalThis.fetch,
  horizonUrl = horizonUrlFor(
    (typeof process !== 'undefined' && process.env?.STELLAR_NETWORK) || 'testnet',
  ),
  timeoutMs = 8000,
  signal,
} = {}) {
  const normalized = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
  if (!TX_HASH_RE.test(normalized)) {
    return { status: 'invalid', hash: normalized };
  }
  if (typeof fetchImpl !== 'function') {
    return { status: 'error', hash: normalized, error: 'fetch is unavailable' };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const base = String(horizonUrl || NETWORK_HORIZON_URLS.testnet).replace(/\/+$/, '');
    const res = await fetchImpl(`${base}/transactions/${normalized}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: signal || controller?.signal,
    });

    if (res?.status === 404) {
      return { status: 'not_found', hash: normalized };
    }
    if (!res?.ok) {
      return { status: 'error', hash: normalized, httpStatus: res?.status ?? null };
    }

    const data = await res.json();
    if (!data || typeof data !== 'object') {
      return { status: 'error', hash: normalized, error: 'Malformed Horizon response' };
    }

    const txHash = typeof data.hash === 'string' ? data.hash.toLowerCase() : normalized;
    if (txHash !== normalized) {
      return { status: 'error', hash: normalized, error: 'Horizon returned a different transaction hash' };
    }
    const ledger = normalizeLedger(data.ledger);
    if (ledger === null) {
      return { status: 'pending', hash: normalized, error: 'Horizon transaction has no ledger sequence yet' };
    }
    if (data.successful === false) {
      return { status: 'failed', hash: txHash, ledger, successful: false };
    }
    return { status: 'success', hash: txHash, ledger, successful: true };
  } catch (err) {
    return {
      status: 'error',
      hash: normalized,
      error: err?.message || 'Horizon request failed',
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Poll Horizon until the transaction is finalized or the timeout elapses.
 *
 * Returns the final poll result augmented with `{ attempts, timedOut }`.
 * Never throws on transient network errors.
 */
export async function waitForHorizonFinality(hash, {
  fetchTransaction,
  fetchImpl = globalThis.fetch,
  horizonUrl,
  intervalMs = HORIZON_POLL_INTERVAL_MS,
  timeoutMs = HORIZON_FINALITY_TIMEOUT_MS,
  maxPolls = Infinity,
  now = () => Date.now(),
  sleep = defaultSleep,
  onPoll,
} = {}) {
  const normalized = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
  if (!TX_HASH_RE.test(normalized)) {
    return { status: 'invalid', hash: normalized, attempts: 0, timedOut: false };
  }

  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  const poll = typeof fetchTransaction === 'function'
    ? fetchTransaction
    : (txHash) => fetchHorizonTransaction(txHash, { fetchImpl, horizonUrl });

  let attempts = 0;
  let last = { status: 'pending', hash: normalized };

  while (true) {
    attempts += 1;
    let result;
    try {
      result = await poll(normalized);
    } catch (err) {
      result = { status: 'error', hash: normalized, error: err?.message || 'fetch failed' };
    }
    if (!result || typeof result !== 'object') {
      result = { status: 'error', hash: normalized };
    }
    last = { hash: normalized, ...result };

    try {
      if (typeof onPoll === 'function') onPoll(last, attempts);
    } catch {
      // listener errors must never break reconciliation
    }

    if (isFinalizedResult(last)) {
      return { ...last, attempts, timedOut: false };
    }
    if (now() >= deadline || attempts >= maxPolls) {
      return { ...last, attempts, timedOut: true };
    }
    await sleep(intervalMs);
  }
}
