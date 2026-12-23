/**
 * Distributed rent-renewer lock (ISP-022).
 * Key convention: renewer:lock:<contract>
 * Ownership token + TTL so a crashed process cannot hold the lock forever.
 */

import { randomBytes } from "node:crypto";

export interface RedisLockClient {
  set?: (
    key: string,
    value: string,
    ...args: Array<string | number>
  ) => Promise<unknown>;
  get?: (key: string) => Promise<string | null>;
  del?: (key: string) => Promise<unknown>;
  eval?: (script: string, numKeys: number, ...args: string[]) => Promise<unknown>;
}

export interface LockResult {
  acquired: boolean;
  token: string | null;
  mode: "redis" | "single-instance" | "deferred";
  reason?: string;
}

const localLocks = new Map<string, { token: string; expiresAt: number }>();

export function lockKey(contractId: string): string {
  return `renewer:lock:${contractId}`;
}

export async function acquireRenewerLock(
  contractId: string,
  redis: RedisLockClient | null,
  opts: { ttlMs?: number; singleInstanceFallback?: boolean } = {},
): Promise<LockResult> {
  const ttlMs = opts.ttlMs ?? 60_000;
  const token = randomBytes(16).toString("hex");
  const key = lockKey(contractId);

  if (redis?.set) {
    try {
      const result = await redis.set(key, token, "PX", ttlMs, "NX");
      const acquired = result === "OK" || result === true;
      return { acquired, token: acquired ? token : null, mode: "redis" };
    } catch (err) {
      return {
        acquired: false,
        token: null,
        mode: "deferred",
        reason: err instanceof Error ? err.message : "redis_error",
      };
    }
  }

  if (opts.singleInstanceFallback) {
    const now = Date.now();
    const existing = localLocks.get(key);
    if (existing && existing.expiresAt > now) {
      return { acquired: false, token: null, mode: "single-instance", reason: "held" };
    }
    localLocks.set(key, { token, expiresAt: now + ttlMs });
    return { acquired: true, token, mode: "single-instance" };
  }

  return {
    acquired: false,
    token: null,
    mode: "deferred",
    reason: "redis_unavailable",
  };
}

export async function releaseRenewerLock(
  contractId: string,
  token: string,
  redis: RedisLockClient | null,
  mode: LockResult["mode"],
): Promise<void> {
  const key = lockKey(contractId);
  if (mode === "redis" && redis) {
    if (redis.eval) {
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      );
      return;
    }
    const current = redis.get ? await redis.get(key) : null;
    if (current === token && redis.del) await redis.del(key);
    return;
  }
  const existing = localLocks.get(key);
  if (existing?.token === token) localLocks.delete(key);
}

export function resetLocalRenewerLocks(): void {
  localLocks.clear();
}
