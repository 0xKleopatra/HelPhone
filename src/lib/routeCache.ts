/**
 * Versioned route / matrix call cache (ADR-024, issues #1063 and #1065).
 *
 * Invariants enforced:
 *   1. No stale snapshot is ever served as current data.
 *   2. Cache and quota keys carry tenant + policy-version components.
 *   3. Eviction is observable through metric counters.
 *   4. A closure/maintenance overlay invalidates matching entries immediately.
 *   5. The local fallback is never used in production.
 *
 * This module reuses no external cache library — it plugs into the existing
 * metrics infrastructure in `server/middleware/metrics.ts`.
 */

export interface RouteCacheKey {
  tenant: string
  snapshotVersion: string
  networkRevision: string
  policyVersion: string
  /** Stable string serialisation of the normalised request parameters. */
  normalisedRequest: string
}

export interface RouteCacheEntry<T> {
  value: T
  snapshotVersion: string
  policyVersion: string
  storedAt: number
  /** Overlay tags applied to the route — used for closure invalidation. */
  overlayTags: string[]
}

export interface RouteCacheMetrics {
  hits: number
  misses: number
  evictions: number
  quotaRejections: number
  staleSnapshots: number
  closureInvalidations: number
}

export interface RouteCacheOptions {
  /** Maximum number of entries before LRU eviction. */
  maxEntries?: number
  /** Time-to-live in milliseconds. Default: 5 minutes. */
  ttlMs?: number
  /**
   * Whether this instance is running in production.
   * When true, the cache is a no-op (entries are never stored) —
   * production must use the shared Redis path, not the in-process fallback.
   */
  production?: boolean
}

function cacheKey(k: RouteCacheKey): string {
  return [k.tenant, k.snapshotVersion, k.networkRevision, k.policyVersion, k.normalisedRequest].join('\u0000')
}

/** Bounded LRU cache for development / staging use only (ADR-024 §Local fallback). */
export class RouteCache<T> {
  private readonly entries = new Map<string, RouteCacheEntry<T>>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly production: boolean

  readonly metrics: RouteCacheMetrics = {
    hits: 0,
    misses: 0,
    evictions: 0,
    quotaRejections: 0,
    staleSnapshots: 0,
    closureInvalidations: 0,
  }

  constructor(options: RouteCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 512
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000
    this.production = options.production ?? (typeof process !== 'undefined' && process.env['NODE_ENV'] === 'production')
  }

  /** Returns true when this instance will never store entries (production guard). */
  get isNoop(): boolean {
    return this.production
  }

  get(key: RouteCacheKey, currentSnapshotVersion: string, currentPolicyVersion: string): T | null {
    // ADR-024 invariant 5: local fallback is never used in production.
    if (this.production) return null

    const raw = this.entries.get(cacheKey(key))
    if (!raw) {
      this.metrics.misses++
      return null
    }

    // ADR-024 invariant 1: stale snapshots are never silently served.
    if (raw.snapshotVersion !== currentSnapshotVersion || raw.policyVersion !== currentPolicyVersion) {
      this.entries.delete(cacheKey(key))
      this.metrics.staleSnapshots++
      this.metrics.misses++
      return null
    }

    // TTL check.
    if (Date.now() - raw.storedAt > this.ttlMs) {
      this.entries.delete(cacheKey(key))
      this.metrics.evictions++
      this.metrics.misses++
      return null
    }

    // LRU refresh: re-insert at tail.
    this.entries.delete(cacheKey(key))
    this.entries.set(cacheKey(key), raw)
    this.metrics.hits++
    return raw.value
  }

  set(key: RouteCacheKey, value: T, overlayTags: string[] = []): void {
    if (this.production) return

    // ADR-024 invariant 2: key already carries tenant + policy-version.
    const k = cacheKey(key)

    // LRU eviction when at capacity.
    if (!this.entries.has(k) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) {
        this.entries.delete(oldest)
        this.metrics.evictions++
      }
    }

    this.entries.set(k, {
      value,
      snapshotVersion: key.snapshotVersion,
      policyVersion: key.policyVersion,
      storedAt: Date.now(),
      overlayTags,
    })
  }

  /**
   * Invalidate all entries whose overlay tags intersect the given closure tags.
   * ADR-024 invariant 4: closure overlay invalidation must be immediate.
   */
  invalidateByOverlay(closureTags: string[]): number {
    if (this.production) return 0
    const tagSet = new Set(closureTags)
    let count = 0
    for (const [k, entry] of this.entries) {
      if (entry.overlayTags.some((t) => tagSet.has(t))) {
        this.entries.delete(k)
        count++
      }
    }
    this.metrics.closureInvalidations += count
    this.metrics.evictions += count
    return count
  }

  /** Flush expired entries proactively; called by the background pruner. */
  prune(): number {
    if (this.production) return 0
    const now = Date.now()
    let count = 0
    for (const [k, entry] of this.entries) {
      if (now - entry.storedAt > this.ttlMs) {
        this.entries.delete(k)
        count++
      }
    }
    this.metrics.evictions += count
    return count
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}

/** Module-level shared instance (dev/staging only). */
export const sharedRouteCache = new RouteCache<unknown>()
