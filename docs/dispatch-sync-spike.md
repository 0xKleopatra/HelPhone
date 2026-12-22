# Dispatch idempotency and offline-sync spike

**Status:** Partial integration spike; server-enforced exactly-once and causal fencing remain follow-up work.

## Current architecture

The merged integration branch provides the previously missing offline components: `src/lib/syncManager.ts` and `src/lib/crashRecovery.ts` coordinate local dispatch journaling and recovery; `src/services/storageEngine.js` provides storage backends; `src/lib/swChannel.ts` elects a Web-Locks leader; `src/lib/crdt.ts` and `src/services/crdtSync.js` synchronize map state; and `server/routes/sync.ts` accepts CRDT operations. The active UI remains `src/pages/Help.jsx`, and the canonical Soroban client is now `src/lib/contract.ts` (the obsolete `contract.js` twin was removed by the integration branch).

The sync route currently deduplicates `(device_id, seq)` in an in-memory `Set`. This helps in-process retries but does not survive server restart, does not enforce a seven-day retention window, and is not an atomic database uniqueness guarantee. The existing sync route is a CRDT transport, not an authoritative dispatch transition service. The Soroban contract still provides the authoritative request state and validates some status preconditions, but it does not accept client mutation IDs or causal sequences.

`docs/adr/ADR-004-offgrid-map-sync.md` and `docs/adr/ADR-007-offline-storage.md` now contain the integration branch's substantive CRDT-pruning and storage decisions. ADR-004 selects a bounded state-vector LWW map rather than Yjs for structured incident data; ADR-007 documents IndexedDB batching, crash-atomic journal order, and Web-Locks/owner-worker considerations. These decisions replace the earlier placeholder ADR drafts.

## Added timeline instrumentation

`src/lib/dispatchTimeline.js` generates UUIDv7 IDs, serializes same-incident local writes with Web Locks where available, records a monotonically increasing local causal sequence, and stores bounded, privacy-minimized events. It is wired around request creation, accept, cancel, and resolve in `src/pages/Help.jsx`; `src/lib/contract.ts` now returns cancel/resolve transaction results so the timeline can capture the Stellar transaction hash. The helper records uncertain outcomes after transport errors and does not store coordinates or profile fields.

The timeline is client-side observability only. The generated mutation ID and sequence are not included in the Soroban contract invocation or enforced by the sync server. localStorage is best-effort, and browsers without Web Locks only get same-tab serialization. A transaction hash is a chain correlation value, not a server ingest ID. Consequently this work does not claim exactly-once delivery or durable offline dispatch.

## Remaining work for the P0 acceptance criteria

1. Extend the authoritative dispatch mutation contract to carry one stable mutation ID and per-incident causal sequence end-to-end.
2. Replace the in-memory sync dedup set with durable, atomic persistence and a retention/purge policy; coordinate this with the direct-to-Soroban authority model.
3. Return a repair payload on stale transitions and make the client apply it to both its journal and CRDT document; field authority must follow ADR-004.
4. Ensure ambiguous Soroban writes are reconciled by their original mutation identity instead of retried as new mutations.
5. Add Playwright multi-tab/service-worker kill-retry-reorder coverage, including 72-hour replay simulation and timeline completeness assertions.
6. Measure 50-item drain latency under network throttling and test crash recovery after a tab/SW termination.

## Validation

Use the repository's `npm test`, `npm run build`, `npm run test:server-features`, and available Playwright scripts. The new `test/dispatch-timeline.test.js` covers UUIDv7 format, local sequence/correlation, lock serialization, and ambiguous failure marking; it is not a substitute for browser chaos or server dedup tests.
