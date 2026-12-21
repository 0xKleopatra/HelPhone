# Gas and resource-fee optimization

## Dynamic resource fee estimation (ISP-022)

Write paths read `minResourceFee` from the simulation on the pinned RPC endpoint and apply a configurable safety multiplier (`SOROBAN_FEE_MULTIPLIER`, default `1.15`). Inclusion fee stays at the existing `BASE_FEE` convention unless the batcher already scaled it by operation count.

- Congestion is reflected by the RPC's current `minResourceFee`; the client does not hardcode testnet fee constants as production defaults.
- Restore preambles contribute their own `minResourceFee` when archived entries must be restored before the original invocation.
- Invalid or missing estimates fall back to a bounded multiple of the inclusion fee and still respect `maxFeeBudget` / existing transaction fee limits.
- Overpayment is limited by the multiplier and the configured max fee. Normal operation should stay close to the simulated resource fee.

## Failure handling

Authorization failures are not retried as fee problems. RPC degradation uses bounded jittered backoff. Footprint expiration and restore-required responses re-simulate after invalidation or restoration rather than immediately resubmitting stale envelopes.
