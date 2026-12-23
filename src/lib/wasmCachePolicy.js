/**
 * Versioned WASM / JSON cache policy shared by the service worker and tests.
 *
 * A WASM response is keyed by its content hash (and schema version), never by
 * a bare URL. That closes the 365-day `wasm-json-cache` stale-pin window: a
 * new schema/WASM build produces a new hashed URL and a new cache key, and
 * activating the updated service worker (skipWaiting + clients.claim) makes
 * the next reload fetch and store it.
 */

export const WASM_CACHE_NAME = 'wasm-json-cache';
export const WASM_CACHE_VERSION = 1;
export const WASM_CACHE_MAX_ENTRIES = 32;
export const WASM_SCHEMA_VERSION = 1;

const HASH_RE = /^[0-9a-f]{64}$/i;

export function normalizeHash(hash) {
  if (typeof hash !== 'string') return null;
  const trimmed = hash.trim().toLowerCase().split(/\s+/)[0];
  return HASH_RE.test(trimmed) ? trimmed : null;
}

export function parseWasmSidecar(text) {
  return normalizeHash(String(text ?? ''));
}

export function isWasmUrl(url) {
  try {
    return new URL(String(url), 'http://localhost').pathname.endsWith('.wasm');
  } catch {
    return false;
  }
}

export function isJsonUrl(url) {
  try {
    return new URL(String(url), 'http://localhost').pathname.endsWith('.json');
  } catch {
    return false;
  }
}

/**
 * Canonical cache key URL. Includes `v=<sha256>` and `sv=<schemaVersion>` for
 * WASM so old and new WASM artifacts can never alias in Cache Storage.
 */
export function wasmCacheKey(url, { hash, schemaVersion = WASM_SCHEMA_VERSION } = {}) {
  const u = new URL(String(url), 'http://localhost');
  const normalized = normalizeHash(hash);
  if (normalized) u.searchParams.set('v', normalized);
  if (schemaVersion != null) u.searchParams.set('sv', String(schemaVersion));
  return u.href;
}

export function wasmCachePath(url) {
  try {
    return new URL(String(url), 'http://localhost').pathname;
  } catch {
    return String(url);
  }
}

/**
 * Given cached Request keys and the freshly fetched WASM request, return the
 * entries that belong to the same pathname but a different hash/schema
 * version (safe to delete after storing the new response).
 */
export function staleWasmEntries(keys, currentUrl) {
  const current = new URL(String(currentUrl), 'http://localhost');
  const currentPath = current.pathname;
  const currentVersion = current.searchParams.get('v');
  const currentSchema = current.searchParams.get('sv');
  const stale = [];
  for (const key of keys || []) {
    const keyUrl = typeof key === 'string' ? key : key?.url;
    if (!keyUrl) continue;
    let parsed;
    try {
      parsed = new URL(keyUrl, 'http://localhost');
    } catch {
      continue;
    }
    if (parsed.pathname !== currentPath) continue;
    const sameVersion = parsed.searchParams.get('v') === currentVersion;
    const sameSchema = (parsed.searchParams.get('sv') ?? String(WASM_SCHEMA_VERSION)) ===
      (currentSchema ?? String(WASM_SCHEMA_VERSION));
    if (!sameVersion || !sameSchema) stale.push(key);
  }
  return stale;
}

/**
 * Pure decision helper used by the service worker. `online` means a network
 * response was available. Returns the cache key and whether the response
 * should be written into the versioned cache.
 */
export function planWasmCacheWrite(url, { hash, schemaVersion = WASM_SCHEMA_VERSION, online = true } = {}) {
  const key = wasmCacheKey(url, { hash, schemaVersion });
  return {
    cacheName: WASM_CACHE_NAME,
    key,
    write: Boolean(online && hash && normalizeHash(hash)),
    purgeStale: true,
  };
}

export default {
  WASM_CACHE_NAME,
  WASM_CACHE_VERSION,
  WASM_CACHE_MAX_ENTRIES,
  WASM_SCHEMA_VERSION,
  normalizeHash,
  parseWasmSidecar,
  isWasmUrl,
  isJsonUrl,
  wasmCacheKey,
  wasmCachePath,
  staleWasmEntries,
  planWasmCacheWrite,
};
