# ADR-029 — Retire the Legacy `contract/` Workspace

**Date:** 2027-01-10
**Status:** Accepted
**Decision owner:** @helphone-contract-owner
**Review required:** @helphone-maintainers (see `.github/CODEOWNERS`)
**Expiry:** 2027-Q2 (removal must land before 2027-07-01)
**Rollback path:** Revert this ADR to *Proposed*; restore `contract/` from git history.

---

## Context

ADR-023 (Proposed, #980) established `contracts/` as the canonical Soroban
workspace and froze `contract/` as a legacy integration fixture that is **not**
a deployment target. ADR-023 recorded two open follow-ups:

1. Migrate every integration reference that still points to `contract/`.
2. Write the retirement ADR that authorises removing `contract/helphone-contract`.

This ADR fulfils item 2 and captures the evidence gathered during item 1 (issue
#1064).

---

## Options considered

### Option A — Keep `contract/` indefinitely

**Pros:** No migration work.

**Cons:** Ambiguous CODEOWNERS review scope; a developer can deploy the wrong
artifact; two SDK major-version pins diverge over time.

### Option B — Retire `contract/` after migrating all references (chosen)

**Description:** Update every script and CI path that references `contract/` to
either reference `contracts/` or to skip the legacy tree explicitly. Remove
the `contract/` directory once no production or CI path depends on it.

**Evidence:** `scripts/verify-wasm-build.sh`, `scripts/generate-sbom.js`,
`scripts/security/cargo_minimal_versions.sh`, `scripts/deploy-local-contract.sh`,
`scripts/license-compliance.js`, and `.github/workflows/cargo-audit.yml` all
referenced `contract/`. Each script has been updated in issue #1064 to either
skip or redirect the legacy tree.

**Pros:**
- One workspace, unambiguous deployment artifact, one SDK pin.
- CODEOWNERS review scope becomes unambiguous.

**Cons:**
- Short migration window; integration tests that depend on the legacy fixture
  must be ported or deleted first.

---

## Decision

**Chosen:** Option B.

**Rationale:** `contracts/` is already canonical per ADR-023. The legacy tree
adds maintenance cost and deployment risk without providing functionality that
`contracts/` does not cover. The integration fixture tests in `contract/` can be
replicated inside `contracts/` or dropped if they duplicate existing coverage.

---

## Consequences

- Scripts updated in this PR no longer include `contract/Cargo.toml` as a
  production path; they skip it with an inline comment referencing this ADR.
- The `cargo-audit` CI workflow no longer triggers on `contract/**` changes.
- `contract/` is to be physically removed in a follow-up PR once ADR-023's
  integration-fixture migration is confirmed complete.
- `docs/adr/README.md` index is updated to reflect *Accepted* status.

---

## Open items

| Item | Owner | Due |
|---|---|---|
| Remove `contract/` directory | @helphone-contract-owner | 2027-Q2 |
| Port or drop legacy integration fixture tests | @helphone-contract-owner | 2027-Q2 |
<!-- ISSUE-END -->
