# ADR-027 — One canonical module per name (`.js`/`.ts` twins)

**Date:** 2026-11-23
**Status:** Accepted
**ISP / Spike:** #901
**Decision owner:** @helphone-maintainers
**Review required:** @helphone-maintainers (see `.github/CODEOWNERS`)

---

## Context

Eleven modules existed twice, as `.js`/`.jsx` and `.ts`/`.tsx`. That is not
only duplication. The two tools in the build read different files:

- **Vite** resolves an extensionless import with its default order
  (`.mjs`, `.js`, `.mts`, `.ts`, `.jsx`, `.tsx`). So the `.js`/`.jsx` twin
  is what runs.
- **TypeScript** (`moduleResolution: bundler`) resolves the `.ts` twin, so
  that is what gets type-checked.

Where the twins had drifted apart, the code that ran was not the code that
was checked. This broke the kiosk page in three ways:

- **`useGeofencing`:** the `.js` file was a one-line stub with no export.
- **`useFocusTrap`:** the `.ts` file was empty, and `Kiosk.tsx` called the
  `.js` hook with its arguments the wrong way round.
- **`useEscapeKey` and `useNetworkQuality`:** `Kiosk.tsx` used the `.ts`
  APIs, but received the `.js` modules.

## Options considered

### Option A — Always keep the TypeScript twin

Simple to state, but it would delete the live implementation in several cases:

- `Help.jsx` is the 5 300-line page every route and test uses. `Help.tsx` is
  a 500-line prototype that never ran.
- The server runs `server/index.js` with plain Node, which imports
  `./base64Utils.js` and `./routes/health.js` by explicit extension.

### Option B — Decide per pair, on evidence (chosen)

For each pair, the evidence was: which file actually runs, who imports it,
and which is the superset. The kept file absorbs anything only the other
had. Callers move to the kept API, and the other twin is deleted.

## Decision

| Module | Canonical | Removed | Why |
|---|---|---|---|
| `src/pages/Help` | `Help.jsx` | `Help.tsx` | `Help.jsx` is the live page (loaded by `main.tsx`, imported by every Help test). `Help.tsx` was an unreachable encrypted-payload prototype; it stays in history. |
| `src/components/MapboxWrapper` | `MapboxWrapper.tsx` | `MapboxWrapper.jsx` | Typed. Merged the `.jsx` ref forwarding and #961 map leak-guard registration into it, kept the `.tsx` `onIsolationChange` and road-network preload, and fixed its typing (pass-through props are react-map-gl `MapProps`). |
| `src/hooks/useEscapeKey` | `useEscapeKey.ts` | `useEscapeKey.js` | One options API: `useEscapeKey(onEscape, { enabled, kioskMode, restoreFocus })`. The `.js` positional API is `{ enabled: active, restoreFocus: true }`; `SosSheet` migrated. |
| `src/hooks/useFocusTrap` | `useFocusTrap.ts` | `useFocusTrap.js` | The `.ts` was empty. The `.js` implementation moved into it, typed. `Kiosk` now calls `useFocusTrap(active, ref)` like every other caller. |
| `src/hooks/useGeofencing` | `useGeofencing.ts` | `useGeofencing.js` | The `.js` was a stub with no export, so `Kiosk` failed to load. |
| `src/hooks/useNetworkQuality` | `useNetworkQuality.js` | `useNetworkQuality.ts` → renamed `useKioskActivity.ts` | Two unrelated hooks shared one name: RPC health (#539, `.js`, used by `NetworkStatusIndicator` and tests) and the kiosk idle/auto-lock tracker (`.ts`, used by `Kiosk`). Both are needed, so the kiosk hook took its own name. |
| `src/lib/useDocumentTitle` | `useDocumentTitle.ts` | `useDocumentTitle.js` | Identical apart from types. |
| `src/lib/wasmMemory` | `wasmMemory.ts` | `wasmMemory.js` | Same API; the `.ts` is the typed, documented version. Explicit `./wasmMemory.js` imports now name the module without an extension. |
| `src/lib/zk` | `zk.ts` | `zk.js` | Superset: browser-proving feasibility limits, plus the integrity-checked sharded circuit loading that `npm run zk:shard` (pre-dev / pre-build) produces. `zk.js` loaded the raw circuit JSON. |
| `server/base64Utils` | `base64Utils.js` | `base64Utils.ts` | Node runs it directly (`server/index.js`, and `../base64Utils.js` from `routes/zk.ts`). The `.ts` robustness fixes (non-`Error` throws, empty-capture and missing-part guards) were merged into the `.js`. |
| `server/routes/health` | `health.js` | `health.ts` | `server/index.js` is its only caller and uses the `{ readiness }` option form; the `.ts` (positional) was unused. |
| `server/index` (#1076) | `index.ts` | `index.js` | `npm run server` (Render) starts `index.ts`, but neither twin could boot on plain Node: `index.ts` called ten helpers it never imported (`keepAliveMiddleware`, `generalLimiter`, `runMigrationsAtStartup`, the whitelist factories…) and imported `.js` paths that exist only as `.ts`, and `index.js` referenced an undefined `eventsRouter` and `frameStream`. The features of both moved into `server/bootstrap/*.ts`; `index.ts` is now the composition root. Tests import `createRateLimiter`/`errorHandler` from `server/bootstrap/middleware.ts`. |

**Guard against regressions:** `eslint.config.js` has a `no-restricted-imports`
rule that names each removed twin. An import of one by explicit extension
fails lint, with a message pointing to the canonical module.

## Batch 2 decision (#1073)

The pairs deferred from #901 — `server/db/*`, `server/lib/redis`,
`server/middleware/*`, `server/routes/events`, and `src/lib/imageProcessor` —
are resolved here. Each `.js` file explicitly documented itself as a mirror of
its `.ts` counterpart, and `server/index.ts` is the canonical server entry
point (run via `node --experimental-strip-types server/index.ts`), so `.ts` is
canonical for all batch 2 pairs.

| Module | Canonical | Removed | Why |
|---|---|---|---|
| `server/db/connection` | `connection.ts` | `connection.js` | `.js` self-described as a mirror; `.ts` is richer (replica-lag helpers, mock pool). |
| `server/db/indexOptimizer` | `indexOptimizer.ts` | `indexOptimizer.js` | `.js` self-described as a mirror; `.ts` adds typed query plans and explain output. |
| `server/db/maintenance` | `maintenance.ts` | `maintenance.js` | `.js` self-described as a mirror; `.ts` is the documented scheduler with jitter. |
| `server/db/migrator` | `migrator.ts` | `migrator.js` | `.js` self-described as a mirror; `.ts` adds checksum verification and rollback guard. |
| `server/db/poolManager` | `poolManager.ts` | `poolManager.js` | `.js` self-described as a mirror; `.ts` adds typed interfaces and health-check logic. |
| `server/lib/redis` | `redis.ts` | `redis.js` | `.js` self-described as a mirror; `.ts` adds `RedisHashClient` type and lazy init. |
| `server/middleware/compression` | `compression.ts` | `compression.js` | `.js` self-described as a mirror; `.ts` is the full Brotli/Gzip pipeline. |
| `server/middleware/cors` | `cors.ts` | `cors.js` | `.js` self-described as a mirror; `.ts` adds CIDR-aware origin validation. |
| `server/middleware/keepAlive` | `keepAlive.ts` | `keepAlive.js` | `.js` self-described as a mirror; `.ts` adds WS reap timing (#909). |
| `server/middleware/logger` | `logger.ts` | `logger.js` | `.js` self-described as a mirror; `.ts` adds Morgan integration and URL redaction. |
| `server/middleware/metrics` | `metrics.ts` | `metrics.js` | `.js` self-described as a mirror; `.ts` adds typed `MetricFamily` and read-file SHAs. |
| `server/middleware/whitelist` | `whitelist.ts` | `whitelist.js` | `.js` self-described as a mirror; `.ts` adds typed Redis hash client and CIDR helpers. |
| `server/routes/events` | `events.ts` | `events.js` | `.js` self-described as a mirror; `.ts` adds domain store integration. |
| `src/lib/imageProcessor` | `imageProcessor.ts` | `imageProcessor.js` | `.js` self-described as a mirror; `.ts` adds EXIF stripping, canvas resize, and type exports. |

**Deferred:** `server/index` — both twins are full implementations that have
diverged significantly. That pair requires a dedicated merge effort and is
tracked separately.

## Consequences

- The kiosk page loads, and gets the geofencing, focus-trap, escape and idle
  hooks it was written for.
- Type-checking now covers the modules that run for every pair above.
- `server/index` twin remains open; all other batch 2 twins are resolved.
