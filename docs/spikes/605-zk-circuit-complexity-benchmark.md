# Spike 605 — ZK aggregation and checkpoint submit-race harness

## Relationship to ISP-008

The original recursive aggregation measurements are not present in this
checkout. The checked-in harness focuses on the widened submit race after
proving: it simulates acceptance followed by a wallet disconnect, waits out
the reconciliation window, and runs concurrent replay workers with the same
dispatch key. It is intentionally deterministic and does not claim to benchmark
Noir proving duration or network latency.

## Run

Use `npm run spike:zk -- --submit --kill-wallet-midflight --n 3` for three
dispatches and append the simulation receipts to
`docs/spikes/results/zk-aggregation.json`. The canonical race-matrix invocation
is `npm run spike:zk -- --submit --mode submit-race --wallets 1 --replays 2`.

The harness prints each lifecycle trace, nullifier reuse check, confirmed hash,
ledger, and simulated contract execution count. Its output identifies itself as
an in-memory simulation; `--submit` means “append the simulation result,” not
“submit a testnet transaction.”

## Results

See [the generated result log](results/zk-aggregation.json). Run it after
changing lock, outbox, retry, or contract idempotency behavior. A passing run
requires one confirmed checkpoint per dispatch and zero duplicate confirmed
hashes. Real wallet-kit timing and transaction latency remain unmeasured until
the Playwright/testnet harness is restored.