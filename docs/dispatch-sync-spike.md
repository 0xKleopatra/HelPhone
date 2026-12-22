# Dispatch idempotency and offline-sync spike

**Status:** Initial repository-aligned spike; production acceptance criteria remain blocked by missing architecture.

## Findings from this checkout

The supplied task description does not match the repository currently checked out. `src/lib/syncManager.ts`, `src/lib/secureStorage.ts`, `src/services/storageEngine.js`, `src/service-worker.js`, `src/lib/swChannel.ts`, the Yjs/CRDT modules, `server/routes/`, a database/migration layer, Playwright, and the two referenced ADRs were absent when this investigation began. There is no `Help.tsx` twin; the active UI is `src/pages/Help.jsx`.

The actual request lifecycle is different: `handleSubmit`, `handleOffer`, cancellation, and resolution in `src/pages/Help.jsx` invoke functions from `src/lib/contract.js`. That module builds and signs Soroban transactions against the configured Stellar testnet contract. The server in `server/index.js` only runs the Noir proof endpoint and health checks; it does not ingest dispatch mutations or persist requests. Dispatch data is currently on-chain, not in Postgres.

The current Rust contract at `contract/contracts/helphone-contract/src/lib.rs` stores request state and enforces some transition preconditions (`accept_request` requires Pending, `cancel_request` requires Pending, and `resolve_request` requires Enroute). It does not accept a client mutation ID or causal sequence, keep a mutation-result registry, return repair payloads, or provide an append-only transition history. Contract-level exactly-once behavior cannot be added by changing a browser-only dedup key; it requires an ABI/storage change and a compatible deployed contract.

This means the requested double-drain and Yjs-vs-outbox reproductions cannot presently run against this repo: there is no outbox, background sync participant, CRDT document, dispatch HTTP API, or Playwright setup to exercise. Similarly, a seven-day SQL unique index and server ingest ID are inapplicable to the existing chain write path. Retrying an ambiguous write after an RPC timeout is specifically risky because a transaction may have committed even if the client did not receive confirmation.

## Implemented spike slice

`src/lib/dispatchTimeline.js` now generates UUIDv7 mutation identifiers, serializes same-incident writes with the Web Locks API when available, assigns a local causal sequence, and records bounded local correlation events. The helper is integrated around request creation, accept, cancel, and resolve flows in `src/pages/Help.jsx`. The timeline associates local sequence and mutation ID with the returned Stellar transaction hash, marks network-error outcomes as uncertain, and intentionally excludes coordinates/profile data. It falls back to tab-local serialization on browsers without Web Locks and marks that reduced coordination level in the event.

This instrumentation is not server-side idempotency, durable outbox storage, causal fencing, or an exactly-once guarantee. The current contract ABI does not receive or enforce the generated ID/sequence, localStorage is best-effort, and the transaction hash is a chain correlation identifier rather than a server ingest ID. These limits are captured in the proposed ADR amendments at `docs/adr/ADR-004-offgrid-map-sync.md` and `docs/adr/ADR-007-offline-storage.md`.

## Follow-up needed for the full P0 request

1. Decide whether dispatch remains direct-to-Soroban or moves behind an authenticated dispatch service; the server and database architecture differs materially between those choices.
2. If retaining Soroban, add an upgrade-compatible mutation registry keyed by incident and UUIDv7, store original results, enforce per-incident causal sequences, and test deployment compatibility before switching the frontend ABI.
3. If adding a server API, define authentication/authorization, database schema, durable dedup retention and purge semantics, and atomic transition plus outbox handling before exposing `/api/sync`.
4. Add a real offline persistence layer, service worker lifecycle/ownership protocol, and explicit recovery of pending versus ambiguous transactions.
5. Introduce a CRDT only for fields that need collaboration; keep dispatch-authority fields under the transition-log hierarchy in ADR-004.
6. Add Playwright and deterministic multi-tab/service-worker chaos infrastructure only after the actual background sync path exists. Current unit coverage checks the local instrumentation, not browser/service-worker chaos, server dedup, 72-hour replay, or production performance.

## Validation available in this repository

Run `npm test` and `npm run build`. Rust contract tests can be run with `cargo test --manifest-path contract/Cargo.toml` where the Rust target/toolchain is installed. There is currently no server feature test script or browser chaos harness in `package.json`.
