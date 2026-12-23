# Device-lab follow-up: low-end Android map rendering (ISP-020)

This document is the integration boundary for hardware that is **not** available
in the current implementation environment. No device-lab results are claimed.

## Target matrix (pending execution)

| Scenario | Target | Status |
|---|---|---|
| Mali / Adreno GPUs | Mid/low Android SoCs | Pending BrowserStack or local device lab |
| ~2 GB RAM | Constrained memory | Pending |
| WebGPU-blocklisted browsers | Chrome Android with GPU blocklist | Pending |
| Constrained network | Fast 3G / 400 kbps | Harness added; not executed here |
| Large responder datasets | 10k–50k points | Harness added; not executed here |

## Forced-failure hooks

Query / env flags consumed by `src/lib/renderTier.ts` and Playwright:

- `?forceWebGpuFailure=1`
- `?forceTransferFailure=1`
- `?forceWorkerFailure=1`
- `?forceWebGlContextLoss=1`

## Measurement hooks (instrumented, not measured here)

- Time to first pin
- Fallback latency
- Rendering tier selected
- Context loss
- Cluster identity changes

## BrowserStack

When `BROWSERSTACK_USERNAME` and `BROWSERSTACK_ACCESS_KEY` are present, CI may
run `tests/e2e/map-fallback.spec.ts` against the documented Android profiles.
Until those credentials exist, the job must stay marked infrastructure-dependent.
