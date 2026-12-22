# Spike #605: Noir Circuit Complexity Analysis & Proving Time vs Memory Matrix

Feeds [ADR-005](../adr/ADR-005-zk-proof-aggregation.md). Raw numbers: [`results/zk-aggregation.json`](results/zk-aggregation.json).

## What was built

| File                                         | Purpose                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `circuits/responder_credential/src/main.nr`  | Inner circuit. A responder proves they hold an authority-issued credential (a Poseidon2 commitment), at or above the required level and not expired, and outputs a per-incident nullifier. 4 Noir tests.                                                                     |
| `circuits/recursive_verifier/src/main.nr`    | Aggregator. Verifies N UltraHonk proofs in-circuit with `std::verify_proof_with_type`, pins the inner VK by a Poseidon2 hash (a public input), forces a shared incident, epoch and minimum level, and rejects duplicate nullifiers. N is a compile-time global. 1 Noir test. |
| `circuits/recursive_verifier/build.sh`       | Builds both packages in a staging directory (see the nargo limitation below). Produces `target/recursive_verifier{,_n1,_n2}.json`.                                                                                                                                           |
| `src/utils/zkProver.js`                      | Host side: proof ↔ field conversion, the VK sponge hash mirroring the circuit, input assembly with the same checks as the circuit (fail before proving), device extrapolation, and a lazily loaded prover with cached-VK verification                                        |
| `scripts/spikes/zk_aggregation_benchmark.js` | This benchmark. Each outer proof runs in a fresh child process, so peak RSS is isolated; WASM memory never shrinks.                                                                                                                                                          |
| `test/zk-aggregation.test.js`                | 11 unit tests of the host-side logic                                                                                                                                                                                                                                         |

## Circuit complexity

| Circuit                   | ACIR opcodes | Backend gates | Dyadic size |
| ------------------------- | ------------ | ------------- | ----------- |
| `responder_credential`    | 17           | 3,738         | 2^12        |
| `recursive_verifier`, N=1 | 150          | 664,993       | 2^20        |
| `recursive_verifier`, N=2 | 153          | 1,389,265     | 2^21        |
| `recursive_verifier`, N=5 | 174          | 3,562,082     | 2^22        |

The ACIR opcode count barely moves with N, because each recursive verification is a single black-box call. In the backend, each call expands to **about 710k gates**, roughly 190× the circuit it verifies. The VK hash, the shared-input constraints and the nullifier checks add under 1 %.

## Proving time vs memory

Measured on an i5-4300U (2 cores / 4 threads, 2014), bb.js 0.87.9 WASM, Node 22.

| Proof     | Threads | Prove                          | Peak RSS     | Result                                                                               |
| --------- | ------- | ------------------------------ | ------------ | ------------------------------------------------------------------------------------ |
| inner × 5 | 4       | 2.3 s (cold), then 0.61–0.76 s | —            | ✔                                                                                    |
| outer N=1 | 4       | **99.1 s**                     | **2,597 MB** | ✔ verified                                                                           |
| outer N=2 | 4       | —                              | 4,026 MB     | ✘ `unreachable` trap: out of memory at the 4 GiB WASM32 limit                        |
| outer N=5 | 4       | —                              | —            | not completed (stopped); 2^22 is 2× the N=2 circuit, which already ran out of memory |

The benchmark script also covers a single-threaded N=1 run, N=1 under the iOS 1 GiB cap, and the keccak/EVM flavour with the Solidity verifier. **These were not run in this time box.** The run was stopped after the N=5 job started, and the JSON was transcribed from its log. N=1 already uses 2.6 GB, so it cannot fit under a 1 GiB cap. An earlier run of the same N=1 job measured 93.1 s and 2,625 MB, which is consistent.

### Extrapolation to devices (assumptions, not measurements)

| Device class                | WASM ceiling              | Realistic tab budget | Aggregate N=1?        | Aggregate N=5?                        |
| --------------------------- | ------------------------- | -------------------- | --------------------- | ------------------------------------- |
| High-end desktop            | 4 GiB                     | about 4 GB           | yes, but memory-heavy | **no** (above the 4 GiB WASM32 limit) |
| Mid-range Android, 4 GB RAM | 4 GiB                     | about 1.5 GB         | no                    | no                                    |
| Budget Android, 2–3 GB RAM  | 4 GiB                     | about 0.8 GB         | no                    | no                                    |
| iPhone Safari               | **1 GiB** (bb.js caps it) | 1 GiB                | no                    | no                                    |

## Verification latency (target: under 500 ms on the client)

| What                                                                      | Time                    |
| ------------------------------------------------------------------------- | ----------------------- |
| Verify one inner proof, VK cached                                         | 39–51 ms                |
| **Verify all 5 inner proofs**                                             | **214 ms**              |
| Verify the aggregated proof (N=1), VK cached                              | 39 ms warm, 57 ms first |
| Regenerate the inner VK (what `backend.verifyProof()` does on every call) | 157 ms                  |
| Regenerate the **outer** VK                                               | **25.8 s**              |

The 500 ms target is met **without** aggregation, as long as verifiers ship precomputed VKs. Aggregation would bring 5 verifications (214 ms) down to one (about 40 ms), but only at the proving costs above.

## On-chain verification cost: model, not measured

Neither chain could be measured in this spike:

- The Soroban `noir_verifier` contract (`ultrahonk_rust_verifier`) is deployed from outside this repository.
- No EVM toolchain (solc, anvil or foundry) was available.
- Native `bb` 0.87 crashes on this CPU with an illegal instruction.

What _is_ measured is that an aggregated proof is **the same size as one inner proof** (14,592 bytes, 456 fields). Public inputs are 2N+4 fields instead of 5 per proof. Verifier work in UltraHonk is dominated by one pairing check plus commitment MSMs of fixed size, independent of the circuit verified. So:

- **Verifying 1 aggregated proof costs about the same as verifying 1 inner proof.** Submitting 5 proofs separately costs about 5×. The saving is about (N−1)/N, which is 80 % for N=5, minus a small increase in public-input calldata.
- **EVM (for sizing only, from EIP-196/197/2028 prices):**
  - Calldata for 14.6 KB costs up to about 235k gas at 16 gas per non-zero byte.
  - The pairing precompile with 2 pairs costs 113k gas.
  - MSM ecMul costs 6,000 gas per point.

  The sumcheck arithmetic on top of these is **not** estimated. Measure it with bb.js `UltraHonkBackend.getSolidityVerifier()` and `forge test --gas-report`.

- **Soroban:** measure with `soroban-sdk`'s `env.cost_estimate().budget()` in a unit test that registers `noir_verifier` with the outer VK. Compare it against the per-transaction instruction limit.

## Toolchain findings

1. **bb.js 0.87 `generateRecursiveProofArtifacts()` returns misaligned VK fields.** It passes a plain `Uint8Array` to `acirVkAsFieldsUltraHonk`, and serialization adds a second length prefix. Field 0 comes out as `0x6e4 << 32` (0x6e4 is the 1,764-byte VK length) instead of the circuit size, and every in-circuit verification then fails deep in WASM (`Builder failure when we have real witnesses`, then `null function or function signature mismatch`). The same thing happens with 0.87.0. Workaround: `api.acirVkAsFieldsUltraHonk(new RawBuffer(vk))`, which is what bb.js's own `generateProof()` does.
2. **Proof layout.** The proof is 456 fields: 16 pairing-point fields plus 440 core fields, with public inputs held separately. The VK is 112 fields and records 5 + 16 = 21 public inputs.
3. `Poseidon2::hash` is private in Noir 1.0.0-beta.9's stdlib, so the circuit uses an explicit width-4, rate-3 sponge.
4. nargo 1.0.0-beta.9 resolves the outermost `Nargo.toml`, so packages under `circuits/` (the `aegis` package) fail with ``Selected package `aegis` was not found``. `build.sh` works around it.
5. The comments in Noir sources must be ASCII.

---

## P0 dispatch latency resolution (feat/zk-dispatch-latency-spike)

Tracking issue: #605 P0. Raw results: [`results/zk-aggregation.json`](results/zk-aggregation.json) (updated run). Soroban testnet evidence: [`results/noir-verifier-testnet.json`](results/noir-verifier-testnet.json).

### Deadline policy

The emergency dispatch budget is **30 s** (`DEFAULT_DISPATCH_DEADLINE_MS = 30_000`, `--deadline 30`). The policy is implemented in `src/lib/zkDispatch.js` / `.ts` and evaluated by `evaluateDispatchPolicy`:

- On-device recursive aggregation is **never** selected for N >= 2: the N=2 circuit already traps at the 4 GiB wasm32 ceiling and N=5 is 2^22 gates (~2x N=2).
- The selected strategy is **`fast-path-inner-bundle`**: prove the tiny 2^12 `responder_credential` circuit on-device for each credential, verify every inner proof locally against the cached keccak VK (~40 ms each), build a deterministic SHA-256 commitment over the canonical ordered bundle, and enqueue the bundle for **native background aggregation** (`native-background-aggregation`) without awaiting it on dispatch.
- N=1 aggregation is only feasible on a device with >= 2.6 GB tab budget and only if its measured latency is under the deadline; in the default floor profile the fast path is always selected. `evaluateDispatchPolicy({ n: 5, deadlineMs: 30000, profile: 'floor-android' })` returns `strategy: fast-path-inner-bundle`, `meetsDeadline: true`, `aggregateFeasible: false`.

### Latency breakdown — per phase, N=1 and N=5

Measured on the host (Intel i5-8365U, 4 cores / 8 threads, Node 22, bb.js 0.87.9, real Noir/bb.js proofs, threads=4). Rows for i5-4300U and Apple M-series are **modeled** from the measured host using `DISPATCH_PROFILES[profile].cpuSlowdown / 0.75` (i5-4300U=1.0, M1=0.5, M2=0.42, floor Android=4.0; floor also represents 2 usable threads). All times in ms; `dispatchMs` excludes background aggregation.

| N | Profile | download | compile | VK fetch | witness | proving | verify | commit | background (not awaited) | dispatchMs | meets 30 s? |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | measured host (i5-8365U) | 0 | 713 | 270 | 75 | 776 | 102 | 9 | 0 | **1,947** | yes |
| 5 | measured host (i5-8365U) | 0 | 795 | 230 | 17 | 4,166 | 359 | 3 | 0 | **5,572** | yes |
| 1 | i5-4300U (modeled) | 0 | 950 | 360 | 100 | 1,035 | 136 | 12 | 1 | **2,595** | yes |
| 5 | i5-4300U (modeled) | 0 | 1,061 | 306 | 23 | 5,555 | 479 | 5 | 0 | **7,429** | yes |
| 1 | Apple M1 (modeled) | 0 | 475 | 180 | 50 | 517 | 68 | 6 | 0 | **1,297** | yes |
| 5 | Apple M1 (modeled) | 0 | 530 | 153 | 12 | 2,777 | 239 | 2 | 0 | **3,715** | yes |
| 1 | Apple M2 (modeled) | 0 | 399 | 151 | 42 | 435 | 57 | 5 | 0 | **1,090** | yes |
| 5 | Apple M2 (modeled) | 0 | 445 | 129 | 10 | 2,333 | 201 | 2 | 0 | **3,120** | yes |
| 1 | floor Android (modeled) | 1 | 3,801 | 1,440 | 400 | 4,140 | 546 | 49 | 2 | **10,379** | yes |
| 5 | floor Android (modeled) | 0 | 4,242 | 1,226 | 93 | 22,220 | 1,914 | 18 | 1 | **29,717** | yes (tight; PWA precompile removes most compile/VK cost) |

Per-proof N=5 measured (host): proving `[743, 729, 787, 980, 926]` ms, verify `[89, 62, 59, 73, 74]` ms, total verify 359 ms with cached VK, background enqueue 0 ms. The full cold-start path is dominated by proving and compile; background aggregation is never awaited.

### Multithreading feasibility

Measured in isolated child processes (`--expose-gc`, `--max-old-space-size=3072`), N=5 real inner proofs:

| Threads | Proving total (ms) | Speedup vs 1T | Peak RSS | Heap after GC |
| ------: | -----------------: | ------------: | -------: | ------------: |
|       1 |              8,206 |         1.00x |   249 MB |        5.1 MB |
|       4 |              4,176 |     **1.97x** |   329 MB |        5.1 MB |
|       8 |              3,737 |     **2.20x** |   435 MB |        5.2 MB |

- Multithreading is real but sub-linear (Amdahl-limited around the serial witness/transcript work); 4 threads adds ~80 MB RSS, 8 threads ~186 MB. The JS heap stays ~5 MB after `global.gc()`, well under the **ISP-003** 512 MiB worker heap budget (`MAX_MEMORY_BYTES=512MiB`, `--max-old-space-size=3072`, maxPages cap 65,536; iOS cap 16,384 pages = 1 GiB).
- SharedArrayBuffer threads require cross-origin isolation: added `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: credentialless`, `Cross-Origin-Resource-Policy: same-origin`, and a tight `Content-Security-Policy` (`worker-src 'self' blob:`, `script-src 'self' 'wasm-unsafe-eval'`) in `server/index.ts`; matching COOP/COEP on Vite dev/preview in `vite.config.ts`. The Vite `/zk` proxy is narrowed so `/zk-assets/*` stays static for PWA caching.
- Worker side: `src/workers/zk-worker.js` reports thread counts only when `crossOriginIsolated && SharedArrayBuffer`; `src/lib/worker-manager.js` configures/warms/proves fast-path actions; `src/lib/provers.js` adds `FastPathProver`. `test/coep-headers-spike.test.js` asserts dev/prod header parity and credentialless COEP for Mapbox compatibility.

### Pipelining / precomputation

Prototype measured by `--mode pipeline` (real artifacts, `public/zk-assets`):

| Phase                                                                   | Cold start | Cache hit / precompiled |                Saved |
| ----------------------------------------------------------------------- | ---------: | ----------------------: | -------------------: |
| Sharded aegis asset load/verify (`aegis.manifest.json` + chunk SHA-256) |    5.42 ms |                 1.46 ms |              3.95 ms |
| Prover warm + 5 proofs + verify + commit                                |   5,471 ms |                3,878 ms | **1,594 ms (29.1%)** |

- Cold-start includes backend compile (~848 ms) + keccak VK fetch (~235 ms); cache-hit reuses the compiled backend and cached 1,760-byte keccak VK. The asset helper validates exact byte length and SHA-256 of every chunk (`precompileZkAssets`).
- **ISP-002 PWA precompile strategy**: `npm run zk:shard` produces `public/zk-assets/aegis.manifest.json` + `aegis.chunkNNNN`; Workbox caches `/zk-assets/aegis.*` CacheFirst in `helphone-zk-assets-v1`; the service worker keeps that cache across activate; `src/main.tsx` warms/verifies the manifest in the background after first paint (failure is non-fatal).
- **First-prove cost is bounded**: N=1 cold dispatch 1.95 s measured / 1.3 s M1 / 2.6 s i5-4300U; N=5 5.57 s measured / 3.7 s M1 / 7.4 s i5-4300U. On floor Android the precompile/cache-hit path keeps N=5 under 30 s (cold modeled 29.7 s; compile+VK ~5.5 s of that is removed on cache hit).

### Fast-path soundness review + Soroban testnet evidence (real proofs, no mocks)

Design: the client never asserts an aggregated proof it did not verify. It (1) proves each tiny inner credential, (2) verifies **every** inner proof locally with the cached keccak VK before returning a dispatch result, (3) commits SHA-256 over the canonical length-prefixed ordered bundle (`helphone:zk-fast-path-bundle:v1`), including all proofs and public inputs, and (4) enqueues the bundle for a native/server aggregator whose result is not awaited. Background aggregation must re-verify every inner proof natively and fold only the exact committed bundle; the commitment is anchored immutably first-wins in `BundleCommitmentRegistry`. If any proof is invalid or the deadline expires, dispatch fails closed.

On Soroban testnet (`https://soroban-testnet.stellar.org`, deployer `GBAWEM...A7OM`), full record in `docs/spikes/results/noir-verifier-testnet.json`:

| Item                                                                   | Result                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noir_verifier` contract                                               | `CDL5GBBIWDEULOBT6KURFTF4SRT3NYJ6SBCJDMFYHP3WBMDFOL5MW7GA` (wasm sha256 `e854b8...577691`; deploy txs `bf676c...ee973b`, `6afb9a...618895`)                                                                                |
| Stored VK                                                              | 1,760 bytes, sha256 `0f54c9dc...c865ef`; on-chain `vk_bytes` matches fixture byte-for-byte                                                                                                                                 |
| Real inner proof (fixture, 14,592 bytes / 456 fields, 5 public inputs) | `verify_proof` tx `0d4a97...e30f36`, ledger 6,390,026, SUCCESS                                                                                                                                                             |
| Real 5-proof fast-path bundle                                          | commitment `00ef4877cb6612ca91f17c9787d6fab20a54ce29a08b1800b8cc02937165c6a8`; bb.js verify all 5 ok (~222 ms); all 5 proofs simulated on-chain ok                                                                         |
| Committed bundle proof #0                                              | `verify_proof` tx `304b97...bbb35b`, ledger 6,390,158, SUCCESS                                                                                                                                                             |
| Mutated proof (one bit flipped)                                        | simulation fails closed with `HostError: Error(Contract, #4)` = `VerificationFailed` (exit 1)                                                                                                                              |
| Bundle commitment registry                                             | `CAJWEHPFCNZZLVINLUC4RJO33EA4NAFVYBLR4KPZ6VIL2FW2KWLKMZNF`; anchor tx `2f95f7...4bf55a9`, ledger 6,390,151, `get` returns `{proof_count:5, incident_id:604605, min_level:2, now_epoch:1900000000, anchored_at:1797974412}` |

No proof-validity regression: bb.js verification and the deployed Rust/Soroban verifier both accept the real proof; a mutated proof is rejected both off-chain and on-chain. The Rust verifier crate (`contracts/noir_verifier/verifier`, provenance in `VERIFIER_PROVENANCE.md`) passed its local real-proof integration test before WASM build/deploy. Fixtures committed under `contracts/noir_verifier/fixtures/` (real proof, public inputs, VK, meta, and 5-proof bundle + metadata).

### Circuit change proposals / ABI / verifier co-upgrade

No circuit source or ABI was changed in this spike: **gate-count delta = 0** (`responder_credential` 3,738; `recursive_verifier` N=1/2/5 664,993 / 1,389,265 / 3,562,082), public-input layout unchanged (5 inner public inputs), and the existing `noir_verifier` contract/VK remain valid. Any future circuit change must include: (a) gate-count delta per N, (b) ABI impact per **ISP-004** (public inputs/proof bytes/transcript), and (c) a verifier co-upgrade plan: rebuild both circuits, regenerate inner/outer VKs from the new bytecode, redeploy `noir_verifier` with the new constructor VK (immutable, no admin), verify `vk_bytes` matches, re-run positive/negative testnet evidence, and update the pinned contract ID.

### Optimization roadmap

1. **Now (shipped)**: 30 s deadline policy + fast-path inner bundle, local cached-VK verification, immutable on-chain commitment, non-blocking background aggregation, PWA shard precompile (ISP-002), COOP/COEP isolation.
2. **Next**: implement the native/server aggregator worker against the committed bundle; add retry/status UI using `/zk/aggregate`; measure Soroban verifier instruction budget with `env.cost_estimate().budget()` for the inner/outer VK (wasm32 outer aggregation remains server/desktop-only).
3. **Later**: consider circuit-level gate reductions only with a full gate delta / ISP-004 ABI / verifier co-upgrade plan; evaluate native `bb`/wasm64 if/when browser memory limits lift.

### Reproduce

```bash
npm run zk:shard
npm run spike:zk -- --mode latency --n 5 --deadline 30
npm run build

# full measurements (latency + threads + pipeline + circuit sizes)
node --expose-gc --max-old-space-size=3072 scripts/spikes/zk_aggregation_benchmark.js \
  --mode full --n 5 --deadline 30 --out docs/spikes/results/zk-aggregation.json

# targeted tests
npx vitest run test/zk-dispatch-latency.test.js test/coep-headers-spike.test.js \
  test/zk-aggregation.test.js test/zk-encoding.test.js test/wasm-memory.test.js
npx playwright test tests/e2e/dispatch-latency.spec.ts --project=chromium

# Soroban contract build / local test / testnet deploy+verify
cd contracts/noir_verifier
cargo test -p ultrahonk_soroban_verifier
cargo build --release --target wasm32v1-none -p noir_verifier -p bundle_commitment_registry
```
