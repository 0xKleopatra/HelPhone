# ADR-004: Off-grid map and dispatch-state synchronization

- **Status:** Proposed spike amendment (the referenced ADR did not exist in this checkout)
- **Date:** 2026-12-22

## Context

The current application does not implement the described Yjs/CRDT synchronization path. The map and request state are loaded in [src/pages/Help.jsx](../../src/pages/Help.jsx), and state-changing operations are sent directly to the Soroban contract through [src/lib/contract.js](../../src/lib/contract.js). There is no `src/lib/crdt.ts`, `src/services/crdtSync.js`, service worker, offline mutation outbox, or server dispatch endpoint in this repository. Therefore there is no existing CRDT winner policy to amend or merge with.

## Decision (target architecture)

When collaborative/offline editing is introduced, resolve fields by authority rather than applying a blanket last-writer-wins rule:

| Field | Authority on reconnect | Offline behavior |
|---|---|---|
| `status`, `assignee`, `zone`, `priority` | Server-committed transition log | Queue intent; reject stale causal sequence and apply repair state |
| Freeform notes and non-authoritative annotations | CRDT merge | Merge concurrently and retain authorship metadata |
| Map geometry / user annotations | CRDT merge, subject to server validation | Preserve valid edits; surface rejected geometry explicitly |

Server repair data must update both the durable client mutation queue and any future shared document. A rejected stale mutation must never be replayed as a fresh transition with a new identity.

## Causality and conflict telemetry

Wall-clock timestamps are diagnostic only. A future transition API must carry a stable `mutationId`, a per-incident `causalSeq`, and a document clock when one exists. The server compares the sequence against its committed sequence and returns the authoritative state plus committed sequence on a stale write. Conflict telemetry must identify the incident and mutation without recording coordinates, contact details, wallet secrets, or freeform note content.

## Consequences

This policy is not active in the current app: Soroban state remains authoritative and there is no CRDT to fast-forward. A contract/API change and deployment are required before clients can claim server-side causal fencing. Until then clients must not advertise offline dispatch or CRDT convergence guarantees.
