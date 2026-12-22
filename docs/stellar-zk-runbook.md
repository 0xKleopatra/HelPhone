# Stellar/ZK Runbook

## Verified Local Toolchain

- Noir/Nargo: `1.0.0-beta.9`
- Barretenberg: `bb v0.87.0`
- Rust via rustup: `~/.cargo/bin/rustc 1.96.0`
- Stellar CLI: `stellar 25.2.0`

The machine also has Homebrew `rustc 1.90.0` earlier in the default shell `PATH`.
Use the rustup binaries explicitly for Soroban commands:

```bash
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo test
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo build --target wasm32v1-none --release
```

## Verified Commands

Frontend:

```bash
npm run build
```

HelPhone contract:

```bash
cd contract
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo test
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo build --target wasm32v1-none --release
```

UltraHonk verifier:

```bash
cd contracts/noir_verifier
./tests/build_circuits.sh
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo build --target wasm32v1-none --release
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo test
```

Aegis Vault:

```bash
cd contracts/aegis_vault
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo test
RUSTC=/Users/paukoh/.cargo/bin/rustc /Users/paukoh/.cargo/bin/cargo build --target wasm32v1-none --release
```

## WASM Outputs

- `contract/target/wasm32v1-none/release/helphone_contract.wasm`
- `contracts/noir_verifier/target/wasm32v1-none/release/ultrahonk_soroban_contract.wasm`
- `contracts/aegis_vault/target/wasm32v1-none/release/aegis_vault.wasm`

## Aegis Funding Flow

`aegis_vault.fund_zone` now requires the 160-byte campaign prefix:

```text
box_x_min | box_x_max | box_y_min | box_y_max | campaign_id
```

Claims must use public inputs with the same prefix. This prevents users from
creating arbitrary self-selected location boxes for a funded campaign.

The frontend proof generator returns `publicInputsPrefix` alongside
`proof`, `publicInputsBytes`, and `nullifier`.

## Checkpoint submission idempotency

The frontend calls these additional HelPhone contract entry points when a
proof-derived idempotency key is available:

- `create_request_idempotent(..., idempotency_key)`
- `accept_request_idempotent(..., idempotency_key)`
- `record_expert_verification_once(..., idempotency_key)`

They store key-to-result mappings and make replay return the original request
ID, responder index, or verification count. The keys are derived from the
dispatch UUID and canonical nullifier; the record operation uses a separate
domain separator. These entry points require a deployed contract update. Build
and deploy/upgrade the Soroban contract first, then configure
`VITE_HELPHONE_CONTRACT_ID`; the currently deployed contract ABI does not
contain them.

Submission rows persist as schema v2 in localStorage. `submitting` legacy rows
migrate to `submitted-pending`; wallet disconnects remain ambiguous and are
reconciled against Horizon for up to ten minutes. Do not retry until the row is
eligible; retries preserve the original nullifier and key. Stellar Expert links
must use only the Horizon-confirmed transaction hash and ledger.

Run `npm test` for lifecycle/concurrency coverage. The `spike:zk` script is an
in-memory race simulation and is not a testnet submit or recursive proving
benchmark; see [Spike 605](spikes/605-zk-circuit-complexity-benchmark.md).
