# ADR 0007: Idempotent checkpoint submission and reconciliation

- **Status:** Accepted for implementation; Soroban deployment required before frontend rollout
- **Date:** 2026-12-22
- **Scope:** ZK-backed request creation, responder acceptance, proof-record writes

## Context

Proof generation, wallet signing, Soroban RPC, Horizon indexing, and browser
storage are independent asynchronous systems. A wallet can disconnect after a
transaction is accepted, and RPC or Horizon can temporarily fail to return its
hash. Treating those cases as terminal failures invites a second transaction;
showing a link before Horizon finality can expose a dead Stellar Expert URL.

This repository has no registered service worker/PWA or Playwright race suite.
The implementation therefore provides a shared replay API and tests its
concurrency contract in-process; an actual service worker can call the same
reconciler when one is added. The current outbox is localStorage-backed (with
an in-memory fallback when browser storage is unavailable); no `secureStorage`
module exists in this repository.

## Decision

Each dispatch gets a UUID before proving. Once the circuit returns its
nullifier, the client derives a primary and a record-phase key:

```text
SHA-256("hp-checkpoint-idem-v1:<dispatch-uuid>:<canonical-nullifier>")
SHA-256("hp-checkpoint-record-idem-v1:<dispatch-uuid>:<canonical-nullifier>")
```

The nullifier and keys are immutable for that dispatch. Contract entry points
persist the key-to-result mapping, so replaying request creation, responder
acceptance, or proof recording returns the original result rather than
applying the effect twice. Idempotency entries are extended toward Soroban's
maximum persistent TTL.

The outbox schema v2 migrates legacy `submitting` rows to bounded pending rows,
repairs legacy disconnect-as-failure rows, deduplicates replicas by dispatch
UUID, and quarantines unreadable/corrupt data. A single dispatch lock uses the
Web Locks API where available. The Soroban mapping is the cross-device and
unsupported-browser backstop.

## Lifecycle

```mermaid
stateDiagram-v2
    [*] --> proving
    proving --> ready_to_submit: proof + nullifier persisted
    ready_to_submit --> submitted_pending: lock acquired; wallet call starts
    submitted_pending --> confirmed: Horizon returns matching hash + ledger
    submitted_pending --> failed_terminal: Horizon confirms on-chain failure
    submitted_pending --> submitted_pending: wallet disconnect / RPC ambiguity
    submitted_pending --> ready_to_submit: bounded window expires; explicit retry
    ready_to_submit --> submitted_pending: retry uses same nullifier + key
    confirmed --> record_pending: proof-record write starts
    record_pending --> record_confirmed: Horizon finality
    record_pending --> record_pending: disconnect / ambiguous result
    record_pending --> record_ready: bounded window expires; explicit retry
```

The live page reconciles on mount, on the browser `online` event, and every 15
seconds while open. Each pass uses a short single-poll budget. Reconciliation
and replay both enter the same lock and reload the canonical outbox row inside
the lock.

## Stellar Expert link policy

Never build an Explorer URL from the submitted/pre-consensus hash. Render a
link only from `confirmedHash` (or `recordConfirmedHash`) after a matching
Horizon transaction response includes a ledger sequence. A Soroban RPC success
or an offer receipt is advisory and remains pending until Horizon verifies the
hash. A matching idempotency key accepts a receipt even if its hash replaced a
prior attempt; Horizon still decides finality.

## Retry and deployment

Retries are user-visible after the 10-minute reconciliation window, preserve
the nullifier/key, and use saved operation data. Request creation is safe to
replay because the contract stores and returns its first request ID. A retry
that reuses a key with a different wallet/request/proof is rejected.

The new `*_idempotent` Soroban entry points are not present in the currently
deployed contract. Build and deploy/upgrade the HelPhone contract, then set
`VITE_HELPHONE_CONTRACT_ID` to that deployment before releasing this frontend.
Do not ship the frontend against the old contract ABI.

## Validation and limitations

- Vitest covers migration, disconnect handling, lock serialization, Horizon
  gating, replacement-hash receipts, and a 20-caller same-dispatch race.
- `npm run spike:zk -- --submit --kill-wallet-midflight --n 3` records a
  deterministic **in-memory simulation**, not testnet transactions. It checks
  idempotent replay behavior but cannot measure real aggregation latency,
  wallet-kit timing, testnet p50, or mobile suspension.
- The repository does not contain the issue's Playwright race spec, actual
  service-worker replay handler, ISP-008 aggregation runner, or benchmark input
  artifacts. Those require follow-up integration against a deployed upgraded
  contract and a wallet-enabled browser harness.
- localStorage is not encrypted secure storage. Outbox rows contain retry
  metadata and public chain data; never add private coordinates or proof
  secrets to them.
- Vercel static-host response headers are configured in `vercel.json`; Express
  middleware protects the prover API and Vite headers cover local dev/preview.