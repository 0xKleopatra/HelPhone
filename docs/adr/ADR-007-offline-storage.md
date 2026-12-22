# ADR-007: Durable offline mutation storage and idempotent dispatch

- **Status:** Proposed spike amendment (the referenced ADR did not exist in this checkout)
- **Date:** 2026-12-22

## Context

The current Help flow in [src/pages/Help.jsx](../../src/pages/Help.jsx) performs wallet-authorized writes directly through [src/lib/contract.js](../../src/lib/contract.js). This checkout has no persistent outbox, encrypted storage engine, service worker, dispatch HTTP API, Postgres layer, or migration framework. It cannot safely queue a wallet signature while offline, and a timed-out wallet/RPC operation can have an ambiguous chain outcome. `dispatchTimeline.js` is only a privacy-minimized local correlation spike; it is not an idempotency authority and does not change the Soroban contract ABI.

## Decision (target architecture)

Before enabling offline dispatch, introduce a durable client mutation record with the contract:

- Every logical mutation gets one UUIDv7 `mutationId`, retained unchanged through retry and recovery.
- The record includes `incidentId`, per-incident `causalSeq`, operation, issue-time Yjs clock if applicable, and local sequence. It excludes precise coordinates and personal profile data.
- The server/contract must atomically bind `(incidentId, mutationId)` to the original result, with a unique constraint and at least seven days of replay protection. Replays return the original result; they do not execute a second transition.
- Any retention policy must be reconciled with deletion/purge requirements. The proposed seven-day window needs privacy/legal review before production deployment.
- A single drain owner should use Web Locks where available. Lock loss is safe because the mutation identity and durable record survive it; Web Locks alone are not a substitute for server idempotency.
- Retry delays use bounded exponential backoff with jitter. Ambiguous writes are reconciled by mutation identity before a new transaction is created.

## Consequences

This ADR is a target contract, not a claim that offline dispatch works today. Soroban contract storage is not a relational database, so the proposed DB unique-index migration must be adapted to a contract-level mutation registry if the current direct-to-chain architecture is retained. The client timeline presently stores only bounded, non-sensitive correlation metadata in localStorage and is best-effort; it is not encrypted durable outbox storage and can be evicted.
