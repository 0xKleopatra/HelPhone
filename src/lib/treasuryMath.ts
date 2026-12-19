/**
 * Integer treasury arithmetic shared by the UI (#1100).
 *
 * The contracts are the source of truth: contracts/maintainer_vault (fee and
 * weighted split) and contracts/helphone_dao/src/sustainability.rs (1% fee).
 * Rules, all on non-negative integers (stroops and basis points):
 *   - every division rounds down, so nothing shown exceeds what can be paid;
 *   - a split leaves its rounding dust in the pool, so shares + dust == pool.
 *
 * test/fixtures/treasury-math-vectors.json is read by both this module's tests
 * and the Rust contract tests.
 */

export const STROOPS_PER_UNIT = 10_000_000n;
export const BPS_DENOMINATOR = 10_000n;

function assertNonNegative(value: bigint, name: string): void {
  if (value < 0n) throw new RangeError(`${name} must not be negative`);
}

function assertBps(bps: number, max: number): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > max) {
    throw new RangeError(`bps must be an integer from 0 to ${max}`);
  }
}

/** `gross * bps / 10000`, rounded down. */
export function protocolFee(gross: bigint, bps: number): bigint {
  assertNonNegative(gross, "gross");
  assertBps(bps, Number(BPS_DENOMINATOR));
  return (gross * BigInt(bps)) / BPS_DENOMINATOR;
}

/** Pro-rata split of `pool` by weight, as `MaintainerVault::disburse` does it. */
export function splitByWeight(pool: bigint, weights: readonly number[]): { shares: bigint[]; dust: bigint } {
  assertNonNegative(pool, "pool");
  if (weights.some((w) => !Number.isInteger(w) || w <= 0)) {
    throw new RangeError("weights must be positive integers");
  }
  const total = weights.reduce((sum, w) => sum + BigInt(w), 0n);
  const shares = weights.map((w) => (pool * BigInt(w)) / total);
  return { shares, dust: pool - shares.reduce((sum, share) => sum + share, 0n) };
}

/**
 * ADR-015 split of collected fees between teaching and maintainer grants.
 * Not on chain yet: no contract stores `teaching_bps`.
 */
export function teachingSlice(
  collected: bigint,
  feeBps: number,
  teachingBps: number,
): { teaching: bigint; grants: bigint } {
  assertNonNegative(collected, "collected");
  assertBps(feeBps, Number(BPS_DENOMINATOR));
  assertBps(teachingBps, feeBps);
  const teaching = feeBps === 0 ? 0n : (collected * BigInt(teachingBps)) / BigInt(feeBps);
  return { teaching, grants: collected - teaching };
}

/**
 * Stroops as a decimal string, truncated to `digits` places. `Infinity` is the
 * "no cap" sentinel from `toAmount`.
 */
export function formatStroopsFloor(value: bigint | number, digits = 2): string {
  if (typeof value === "number" && !Number.isFinite(value)) return "∞";
  const stroops = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const magnitude = stroops < 0n ? -stroops : stroops;
  const places = Math.min(Math.max(digits, 0), 7);
  const fraction = (magnitude % STROOPS_PER_UNIT).toString().padStart(7, "0").slice(0, places);
  const sign = stroops < 0n ? "-" : "";
  return `${sign}${magnitude / STROOPS_PER_UNIT}${places ? `.${fraction}` : ""}`;
}
