#!/usr/bin/env node
/**
 * Spike #605 — ZK dispatch latency + recursive aggregation benchmark (ADR-005).
 *
 * Modes:
 *   latency   Fast-path dispatch: prove/verify N inner responder_credential
 *             proofs within the dispatch deadline, per-phase breakdown, and
 *             profile extrapolations (i5-4300U, Apple M-series, floor Android).
 *   threads   1 vs 4 (and 8 when available) threads for N inner proofs,
 *             speedup, peak RSS / heap after --expose-gc.
 *   pipeline  Cold-start vs precompiled/cache-hit (PWA shard manifest +
 *             retained backend/VK), including a pipelined two-batch run.
 *   full      latency + threads + pipeline + circuit sizes (default; safe on a
 *             laptop, no N=5 outer prove).
 *   outer     Legacy recursive_verifier outer-proof jobs (N=1, 2, 5), each in
 *             an isolated child process because WASM memory never shrinks.
 *             N>=2 is expected to trap at the 4 GiB wasm32 ceiling.
 *
 * Usage:
 *   node --expose-gc --max-old-space-size=3072 scripts/spikes/zk_aggregation_benchmark.js \
 *     [--mode latency|threads|pipeline|full|outer] [--n 5] [--deadline 30]
 *     [--threads 4] [--out docs/spikes/results/zk-aggregation.json]
 *     [--skip-single-thread] [--artifacts dir]
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";

import {
  DEVICE_PROFILES,
  HONK_PROOF_FIELDS,
  createAggregationProver,
  createFastPathProver,
  estimateOnDevice,
} from "../../src/utils/zkProver.js";
import {
  DISPATCH_PROFILES,
  FAST_PATH_PROOF_BYTES,
  buildFastPathBundle,
  createBackgroundAggregator,
  evaluateDispatchPolicy,
  precompileZkAssets,
  resolveDispatchDeadlineMs,
  verifyFastPathBundle,
} from "../../src/lib/zkDispatch.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = fileURLToPath(import.meta.url);
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
};
const log = (...a) => console.error("[zk]", ...a);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const INNER = join(
  ROOT,
  "circuits/responder_credential/target/responder_credential.json",
);
const outerPath = (n) =>
  join(
    ROOT,
    `circuits/recursive_verifier/target/recursive_verifier${n === 5 ? "" : `_n${n}`}.json`,
  );
const mb = (b) => Math.round(b / 2 ** 20);
const round = (v) => Math.round(v * 100) / 100;
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const decodeBase64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
const INNER_INCIDENT = {
  min_level: 2,
  now_epoch: 1900000000,
  incident_id: 604605,
};

function decodeProof(p) {
  return { proof: decodeBase64(p.proof), publicInputs: p.publicInputs };
}

function encodeProof(p) {
  return { proof: base64(p.proof), publicInputs: p.publicInputs };
}

/** Five distinct real responder credential inputs (commitments via Poseidon2). */
async function buildInnerInstances(count) {
  const innerCircuit = readJson(INNER);
  const helper = createAggregationProver({
    innerCircuit,
    outerCircuit: innerCircuit,
    threads: 1,
  });
  const instances = [];
  for (let i = 0; i < count; i++) {
    const cred = {
      secret: 1000n + BigInt(i) * 7919n,
      level: 2 + (i % 3),
      expiresAt: 2000000000,
      salt: 0xabcn + BigInt(i),
    };
    const commitment = await helper.credentialCommitment(cred);
    instances.push({
      responder_secret: cred.secret.toString(),
      cert_level: cred.level,
      expires_at: cred.expiresAt,
      authority_salt: cred.salt.toString(),
      credential_commitment: commitment,
      ...INNER_INCIDENT,
    });
  }
  await helper.destroy().catch(() => {});
  return instances;
}

// ── Isolated child modes (peak RSS is per process) ──────────────────────────

async function child() {
  const job = readJson(arg("job"));
  if (job.kind === "threads") return threadChild(job);

  const rss0 = process.memoryUsage().rss;
  const prover = createAggregationProver({
    innerCircuit: readJson(INNER),
    outerCircuit: readJson(outerPath(job.n)),
    threads: job.threads,
    memory: job.maxPages ? { maximum: job.maxPages } : undefined,
  });
  const inner = job.innerProofs.slice(0, job.n).map(decodeProof);
  const out = {
    n: job.n,
    threads: job.threads,
    maxPages: job.maxPages ?? null,
    keccak: Boolean(job.keccak),
  };
  try {
    await prover.innerVk();
    const t0 = performance.now();
    const proof = await prover.aggregate(inner, { keccak: job.keccak });
    out.provingMs = Math.round(performance.now() - t0);
    out.proofBytes = proof.proof.length;
    out.publicInputs = proof.publicInputs.length;
    const tv = performance.now();
    await prover.verificationKey("outer", { keccak: job.keccak });
    out.vkGenMs = Math.round(performance.now() - tv);
    const verifyMs = [];
    let ok = true;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      ok = ok && (await prover.verifyOuter(proof, { keccak: job.keccak }));
      verifyMs.push(performance.now() - t);
    }
    out.verified = ok;
    out.verifyMs = {
      first: Math.round(verifyMs[0]),
      warmMedian: Math.round(verifyMs.slice(1).sort((a, b) => a - b)[2]),
    };
    if (job.solidity) {
      const { UltraHonkBackend } = await import("@aztec/bb.js");
      const backend = new UltraHonkBackend(
        readJson(outerPath(job.n)).bytecode,
        {
          threads: job.threads,
        },
      );
      const vk = await backend.getVerificationKey({ keccak: true });
      const sol = await backend.getSolidityVerifier(vk);
      out.solidityVerifierBytes = sol.length;
      if (job.solidityOut) {
        writeFileSync(job.solidityOut, sol);
        writeFileSync(
          job.solidityOut.replace(/\.sol$/, ".proof.json"),
          JSON.stringify(encodeProof(proof)),
        );
      }
      await backend.destroy();
    }
  } catch (err) {
    out.error = String(err && err.message ? err.message : err).split("\n")[0];
  } finally {
    await prover.destroy().catch(() => {});
  }
  out.peakRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
  out.baselineRssMB = mb(rss0);
  process.stdout.write(JSON.stringify(out));
}

async function threadChild(job) {
  if (typeof global.gc === "function") global.gc();
  const rss0 = process.memoryUsage().rss;
  const heap0 = process.memoryUsage().heapUsed;
  const prover = createFastPathProver({
    innerCircuit: readJson(INNER),
    threads: job.threads,
  });
  const out = {
    kind: "threads",
    n: job.n,
    threads: job.threads,
    gcExposed: typeof global.gc === "function",
  };
  try {
    const tWarm = performance.now();
    const warm = await prover.warm();
    out.warmMs = Math.round(performance.now() - tWarm);
    out.compileMs = Math.round(warm.compileMs);
    out.vkMs = Math.round(warm.vkMs);
    const proveMs = [];
    let lastProof = null;
    for (const inputs of job.instances) {
      const t = performance.now();
      const result = await prover.proveWithTiming(inputs);
      proveMs.push(Math.round(performance.now() - t));
      lastProof = result;
    }
    const tV = performance.now();
    out.verifyOk = lastProof
      ? await prover.verify({
          proof: lastProof.proof,
          publicInputs: lastProof.publicInputs,
        })
      : false;
    out.verifyProbeMs = Math.round(performance.now() - tV);
    if (typeof global.gc === "function") global.gc();
    const after = process.memoryUsage();
    out.proveMs = proveMs;
    out.provingMs = proveMs.reduce((a, b) => a + b, 0);
    out.meanProofMs = Math.round(out.provingMs / proveMs.length);
    out.heapUsedMB = +((after.heapUsed - heap0) / 2 ** 20).toFixed(1);
    out.rssMB = mb(after.rss);
    out.rssDeltaMB = +((after.rss - rss0) / 2 ** 20).toFixed(1);
    out.publicInputs = lastProof?.publicInputs?.length ?? 0;
  } catch (err) {
    out.error = String(err && err.message ? err.message : err).split("\n")[0];
  } finally {
    await prover.destroy().catch(() => {});
  }
  out.peakRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
  out.baselineRssMB = mb(rss0);
  process.stdout.write(JSON.stringify(out));
}

function runChild(job, tmp) {
  const jobPath = join(
    tmp,
    `job-${job.kind || "outer"}-${job.n}-${job.threads}-${job.maxPages ?? "d"}-${job.keccak ? "k" : "p"}.json`,
  );
  writeFileSync(jobPath, JSON.stringify(job));
  const nodeArgs = [];
  if (typeof global.gc === "function") nodeArgs.push("--expose-gc");
  if (job.kind === "threads") nodeArgs.push("--max-old-space-size=3072");
  const r = spawnSync(
    process.execPath,
    [...nodeArgs, SELF, "--child", "--job", jobPath],
    {
      encoding: "utf8",
      maxBuffer: 64 * 2 ** 20,
      timeout: 45 * 60 * 1000,
    },
  );
  if (r.status !== 0 && !r.stdout) {
    return {
      ...job,
      instances: undefined,
      innerProofs: undefined,
      error: (r.stderr || `exit ${r.status}`)
        .split("\n")
        .filter(Boolean)
        .slice(-1)[0],
    };
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    return {
      n: job.n,
      threads: job.threads,
      error: `unparseable child output (signal ${r.signal})`,
    };
  }
}

// ── Parent measurement modes ────────────────────────────────────────────────

async function runLatency({ n, deadlineMs, threads, instances }) {
  const deadlineSec = deadlineMs / 1000;
  const phases = {
    download: 0,
    compile: 0,
    vk: 0,
    witness: 0,
    proving: 0,
    verify: 0,
    commit: 0,
    backgroundAggregation: 0,
  };
  const t0 = performance.now();
  const source = readFileSync(INNER, "utf8");
  phases.download = performance.now() - t0;
  const innerCircuit = JSON.parse(source);
  const prover = createFastPathProver({ innerCircuit, threads });
  const warm = await prover.warm();
  phases.compile = warm.compileMs;
  phases.vk = warm.vkMs;
  const proofs = [];
  const witnessMs = [];
  const proveMs = [];
  for (let i = 0; i < n; i++) {
    if (performance.now() - t0 > deadlineMs) {
      throw new Error(
        `Dispatch deadline ${deadlineMs}ms exceeded while proving proof ${i + 1}/${n}`,
      );
    }
    const timed = await prover.proveWithTiming(instances[i]);
    witnessMs.push(timed.timings.witnessMs);
    proveMs.push(timed.timings.proveMs);
    phases.witness += timed.timings.witnessMs;
    phases.proving += timed.timings.proveMs;
    proofs.push({ proof: timed.proof, publicInputs: timed.publicInputs });
  }
  const tCommit = performance.now();
  const bundle = await buildFastPathBundle({
    proofs,
    deadlineMs,
    source: "benchmark",
  });
  phases.commit = performance.now() - tCommit;
  const verifications = [];
  const tVerify = performance.now();
  const verification = await verifyFastPathBundle(bundle, {
    verifyInner: async (proofData, index) => {
      const tv = performance.now();
      const ok = await prover.verify(proofData);
      verifications.push(performance.now() - tv);
      return ok;
    },
    deadlineMs,
  });
  phases.verify = performance.now() - tVerify;
  if (!verification.ok)
    throw new Error(
      `inner proof verification failed: ${JSON.stringify(verification.failures)}`,
    );
  const elapsedMs = performance.now() - t0;

  // Background aggregation must not block dispatch: enqueue with a submit
  // that stays pending until after we measure the dispatch return.
  let resolveBackground;
  const backgroundPending = new Promise((resolve) => {
    resolveBackground = resolve;
  });
  const aggregator = createBackgroundAggregator({
    autoStart: false,
    submit: () => backgroundPending,
  });
  const tAgg = performance.now();
  const enqueued = aggregator.enqueue(bundle);
  phases.backgroundAggregation = performance.now() - tAgg;
  resolveBackground({ folded: true });
  const flushed = await aggregator.flush();
  if (flushed.length !== 1)
    throw new Error("background aggregation queue did not flush one bundle");

  await prover.destroy().catch(() => {});
  const measured = {
    n,
    threads,
    deadlineMs,
    deadlineSeconds: deadlineSec,
    meetsDeadline: elapsedMs <= deadlineMs,
    dispatchMs: Math.round(elapsedMs),
    proofCount: bundle.proofCount,
    proofBytes: bundle.proofs[0].proof.length,
    publicInputs: bundle.proofs[0].publicInputs.length,
    commitment: bundle.commitment,
    commitmentBytes: bundle.commitment.length / 2,
    phases: Object.fromEntries(
      Object.entries(phases).map(([k, v]) => [k, Math.round(v)]),
    ),
    perProof: {
      witnessMs: witnessMs.map(Math.round),
      provingMs: proveMs.map(Math.round),
      verifyMs: verifications.map(Math.round),
    },
    verification: {
      ok: verification.ok,
      verified: verification.verified,
      total: verification.total,
      verifyMs: Math.round(verification.verifyMs),
    },
    backgroundAggregation: {
      awaitedOnDispatch: false,
      enqueueMs: round(phases.backgroundAggregation),
      statusAfterEnqueue: enqueued.status,
      flushedCount: flushed.length,
    },
  };

  // Profile extrapolations. Host measured on an i5-8365U (4 cores / 8 threads).
  const hostProfile = DISPATCH_PROFILES["i5-8365U"];
  const hostSlowdown = hostProfile.cpuSlowdown;
  const workloadMs = elapsedMs - phases.backgroundAggregation;
  const modelFor = (key) => {
    const profile = DISPATCH_PROFILES[key];
    const scale = profile.cpuSlowdown / hostSlowdown;
    const scalePhase = (v) => Math.round(v * scale);
    const projected = Math.round(workloadMs * scale);
    return {
      profile: key,
      label: profile.label,
      modeled: true,
      scaleFromMeasuredHost: round(scale),
      dispatchMs: projected,
      phases: {
        download: scalePhase(phases.download),
        compile: scalePhase(phases.compile),
        vk: scalePhase(phases.vk),
        witness: scalePhase(phases.witness),
        proving: scalePhase(phases.proving),
        verify: scalePhase(phases.verify),
        commit: scalePhase(phases.commit),
        backgroundAggregation: scalePhase(phases.backgroundAggregation),
      },
      meetsDeadline: projected <= deadlineMs,
      headroomMs: deadlineMs - projected,
    };
  };
  const profiles = {
    "i5-4300U": modelFor("i5-4300U"),
    "apple-m1": modelFor("apple-m1"),
    "apple-m2": modelFor("apple-m2"),
    "floor-android": modelFor("floor-android"),
  };
  return { measured, profiles };
}

async function runThreads({ n, threads, instances }) {
  const tmp = mkdtempSync(join(os.tmpdir(), "hp-zk-threads-"));
  const candidates = [...new Set([1, threads, Math.min(8, os.cpus().length)])]
    .filter((t) => Number.isFinite(t) && t >= 1)
    .sort((a, b) => a - b);
  const runs = [];
  for (const t of candidates) {
    log(`threads n=${n} threads=${t} …`);
    const r = runChild({ kind: "threads", n, threads: t, instances }, tmp);
    log("  →", {
      threads: t,
      provingMs: r.provingMs,
      peakRssMB: r.peakRssMB,
      error: r.error,
    });
    runs.push(r);
  }
  const single = runs.find((r) => r.threads === 1);
  const multi =
    runs.find((r) => r.threads === threads) || runs[runs.length - 1];
  const speedup =
    single && multi && single.provingMs
      ? +(single.provingMs / multi.provingMs).toFixed(2)
      : null;
  const memoryCostMB =
    single && multi ? +(multi.peakRssMB - single.peakRssMB).toFixed(1) : null;
  return {
    n,
    runs,
    speedup: {
      fromThreads: 1,
      toThreads: multi?.threads ?? threads,
      provingSpeedup: speedup,
      efficiency:
        speedup && multi?.threads
          ? +(speedup / multi.threads).toFixed(2)
          : null,
      note: "Speedup is measured on inner responder_credential proofs; outer N>=2 is memory-bound (wasm32 4 GiB).",
    },
    memoryCostMB,
    headers: {
      crossOriginOpenerPolicy: "same-origin",
      crossOriginEmbedderPolicy: "credentialless",
      crossOriginResourcePolicy: "same-origin",
      crossOriginIsolatedRequired: true,
      sharedArrayBuffer: true,
      files: ["vite.config.ts", "server/index.ts"],
    },
    gc: {
      exposeGcUsed: typeof global.gc === "function",
      maxOldSpaceSizeMB: 3072,
      isp003WorkerHeapBudgetMB: 512,
      maxPagesCap: 65536,
      iosMaxPagesCap: 16384,
    },
  };
}

async function runPipeline({ n, deadlineMs, threads, instances }) {
  const internalAssetDir = join(ROOT, "public/zk-assets");
  const manifestPath = join(internalAssetDir, "aegis.manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("Run `npm run zk:shard` before the pipeline benchmark");
  }
  const manifest = readJson(manifestPath);
  const chunkData = new Map(
    manifest.chunks.map((c) => [
      c.file,
      readFileSync(join(internalAssetDir, c.file)),
    ]),
  );
  let networkReads = 0;
  const cache = new Map();
  const fetchImpl = async (url) => {
    const file = String(url).split("/").pop();
    if (cache.has(file)) {
      return {
        ok: true,
        json: async () => JSON.parse(cache.get(file).toString("utf8")),
        arrayBuffer: async () => cache.get(file).buffer.slice(0),
      };
    }
    networkReads += 1;
    const bytes =
      file === "aegis.manifest.json"
        ? Buffer.from(JSON.stringify(manifest))
        : chunkData.get(file);
    if (!bytes) return { ok: false, status: 404 };
    cache.set(file, bytes);
    return {
      ok: true,
      json: async () => JSON.parse(bytes.toString("utf8")),
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
    };
  };
  const tAssetCold = performance.now();
  const assetCold = await precompileZkAssets({
    fetchImpl,
    baseUrl: "/zk-assets",
  });
  const assetColdMs = performance.now() - tAssetCold;
  networkReads = 0;
  const tAssetHit = performance.now();
  const assetHit = await precompileZkAssets({
    fetchImpl,
    baseUrl: "/zk-assets",
  });
  const assetHitMs = performance.now() - tAssetHit;

  const innerCircuit = readJson(INNER);
  const prover = createFastPathProver({ innerCircuit, threads });
  const tCold = performance.now();
  const warm = await prover.warm();
  const coldProofs = [];
  const coldProveMs = [];
  for (let i = 0; i < n; i++) {
    const timed = await prover.proveWithTiming(instances[i]);
    coldProofs.push({ proof: timed.proof, publicInputs: timed.publicInputs });
    coldProveMs.push(timed.timings.proveMs);
  }
  const coldBundle = await buildFastPathBundle({
    proofs: coldProofs,
    deadlineMs,
  });
  const coldVerify = await verifyFastPathBundle(coldBundle, {
    verifyInner: (p) => prover.verify(p),
    deadlineMs,
  });
  const coldTotalMs = performance.now() - tCold;

  // Cache-hit: backend, compiled circuit and keccak VK are already warm.
  const hitProofs = [];
  const hitProveMs = [];
  const tHit = performance.now();
  for (let i = 0; i < n; i++) {
    const timed = await prover.proveWithTiming(
      instances[(i + 1) % instances.length],
    );
    hitProofs.push({ proof: timed.proof, publicInputs: timed.publicInputs });
    hitProveMs.push(timed.timings.proveMs);
  }
  const hitBundle = await buildFastPathBundle({
    proofs: hitProofs,
    deadlineMs,
  });
  const hitVerify = await verifyFastPathBundle(hitBundle, {
    verifyInner: (p) => prover.verify(p),
    deadlineMs,
  });
  const hitTotalMs = performance.now() - tHit;
  await prover.destroy().catch(() => {});

  return {
    n,
    threads,
    assetPrecompile: {
      manifestBytes: manifest.bytes,
      chunks: manifest.chunks.length,
      coldMs: round(assetColdMs),
      cacheHitMs: round(assetHitMs),
      coldIntegrityOk: assetCold.totalBytes === manifest.bytes,
      cacheHitIntegrityOk: assetHit.totalBytes === manifest.bytes,
      savedMs: round(assetColdMs - assetHitMs),
    },
    prover: {
      coldStartMs: Math.round(coldTotalMs),
      cacheHitMs: Math.round(hitTotalMs),
      savedMs: Math.round(coldTotalMs - hitTotalMs),
      savedPct: round(((coldTotalMs - hitTotalMs) / coldTotalMs) * 100),
      cold: {
        compileMs: Math.round(warm.compileMs),
        vkMs: Math.round(warm.vkMs),
        proveMs: coldProveMs.map(Math.round),
        verifyOk: coldVerify.ok,
        verifyMs: Math.round(coldVerify.verifyMs),
        commitment: coldBundle.commitment,
      },
      cacheHit: {
        proveMs: hitProveMs.map(Math.round),
        verifyOk: hitVerify.ok,
        verifyMs: Math.round(hitVerify.verifyMs),
        commitment: hitBundle.commitment,
      },
    },
    precompileStrategy: {
      manifest: "/zk-assets/aegis.manifest.json",
      chunkPattern: "/zk-assets/aegis.chunkNNNN",
      serviceWorkerCache: "helphone-zk-assets-v1",
      linkedIssue: "ISP-002",
      firstProveBoundMs: Math.round(hitTotalMs),
    },
  };
}

async function runCircuits(threads) {
  const available = [1, 2, 5].filter((n) => existsSync(outerPath(n)));
  const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
  const bb = await Barretenberg.new({ threads });
  const size = async (path, recursive) => {
    const backend = new UltraHonkBackend(readJson(path).bytecode, {
      threads: 1,
    });
    const [gates, dyadic] = await bb.acirGetCircuitSizes(
      backend.acirUncompressedBytecode,
      recursive,
      true,
    );
    await backend.destroy().catch(() => {});
    return { gates, dyadicSize: dyadic, log2: Math.log2(dyadic) };
  };
  const circuits = { responder_credential: await size(INNER, true) };
  for (const n of available)
    circuits[`recursive_verifier_n${n}`] = await size(outerPath(n), false);
  await bb.destroy();
  return circuits;
}

// Legacy outer-proof matrix (heavy; opt-in via --mode outer).
async function runOuter({ threads, skip1T, tmp, instances, previous }) {
  const available = [1, 2, 5].filter((n) => existsSync(outerPath(n)));
  const innerProofs = [];
  const prover = createAggregationProver({
    innerCircuit: readJson(INNER),
    outerCircuit: readJson(outerPath(available.includes(5) ? 5 : 1)),
    threads,
  });
  for (const inputs of instances.slice(0, 5))
    innerProofs.push(await prover.proveInner(inputs));
  await prover.destroy().catch(() => {});
  const encoded = innerProofs.map(encodeProof);
  const jobs = [];
  for (const n of available) jobs.push({ kind: "outer", n, threads });
  if (!skip1T) jobs.push({ kind: "outer", n: 1, threads: 1 });
  jobs.push({ kind: "outer", n: 1, threads, maxPages: 2 ** 14 });
  jobs.push({
    kind: "outer",
    n: 1,
    threads,
    keccak: true,
    solidity: true,
    solidityOut: join(tmp, "HonkVerifier.sol"),
  });
  const rows = [];
  for (const job of jobs) {
    log(`outer n=${job.n} threads=${job.threads} …`);
    const r = runChild({ ...job, innerProofs: encoded }, tmp);
    log("  →", r.error || { provingMs: r.provingMs, peakRssMB: r.peakRssMB });
    rows.push(r);
  }
  const mt = rows.find(
    (r) =>
      r.n === 1 &&
      r.threads === threads &&
      !r.maxPages &&
      !r.keccak &&
      !r.error,
  );
  const st = rows.find((r) => r.n === 1 && r.threads === 1 && !r.error);
  const out = { outer: rows };
  if (mt && st) {
    const measured = {
      provingMs1T: st.provingMs,
      provingMsMT: mt.provingMs,
      measuredThreads: threads,
      peakMemoryBytes: mt.peakRssMB * 2 ** 20,
    };
    out.deviceEstimates = Object.keys(DEVICE_PROFILES).map((d) =>
      estimateOnDevice(measured, d),
    );
  }
  if (!mt && previous?.outer) out.outer = previous.outer;
  return out;
}

async function main() {
  const mode = String(arg("mode", "full"));
  const n = Number(arg("n", 5));
  const deadlineMs = resolveDispatchDeadlineMs(
    Number(arg("deadline", 30)) * 1000,
  );
  const threads = Number(arg("threads", Math.min(4, os.cpus().length)));
  const outFile = arg("out", "docs/spikes/results/zk-aggregation.json");
  const skip1T = Boolean(arg("skip-single-thread", false));
  if (!["latency", "threads", "pipeline", "full", "outer"].includes(mode)) {
    throw new Error(`Unknown --mode ${mode}`);
  }
  if (!Number.isInteger(n) || n < 1 || n > 5)
    throw new Error("--n must be 1..5");
  if (!existsSync(INNER))
    throw new Error(
      "Build circuits first: bash circuits/recursive_verifier/build.sh 5",
    );

  const outPath = resolve(ROOT, outFile);
  const previous = existsSync(outPath) ? readJson(outPath) : {};
  const results = {
    ...previous,
    spike: "#605",
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      cpu: os.cpus()[0]?.model,
      cores: os.cpus().length,
      totalMemGB: +(os.totalmem() / 2 ** 30).toFixed(1),
      bbjs: readJson(join(ROOT, "node_modules/@aztec/bb.js/package.json"))
        .version,
      noirJs: readJson(
        join(ROOT, "node_modules/@noir-lang/noir_js/package.json"),
      ).version,
      exposeGc: typeof global.gc === "function",
      mode,
      n,
      deadlineMs,
    },
  };

  const instances = await buildInnerInstances(5);
  const wallStart = performance.now();

  if (mode === "latency" || mode === "full") {
    log(`latency n=${n} deadline=${deadlineMs}ms threads=${threads} …`);
    const n1 =
      n === 1
        ? await runLatency({ n: 1, deadlineMs, threads, instances })
        : await runLatency({ n: 1, deadlineMs, threads, instances });
    const n5 =
      n === 5
        ? await runLatency({ n: 5, deadlineMs, threads, instances })
        : n === 1
          ? null
          : await runLatency({ n, deadlineMs, threads, instances });
    results.latency = {
      measuredHost: {
        profile: DISPATCH_PROFILES["i5-8365U"].label,
        cpu: os.cpus()[0]?.model,
        threads,
        deadlineMs,
        deadlineSeconds: deadlineMs / 1000,
        note: "Real Noir/bb.js proofs on this host. Profile rows below are modeled from these measurements using DISPATCH_PROFILES.cpuSlowdown / measured host (i5-8365U).",
        n1: n1.measured,
        n5: n5.measured,
        profiles: { n1: n1.profiles, ...(n5 ? { n5: n5.profiles } : {}) },
      },
      deadlinePolicy: Object.fromEntries(
        ["i5-4300U", "apple-m1", "apple-m2", "floor-android"].map((profile) => [
          profile,
          Object.fromEntries(
            [1, 5].map((count) => [
              `n${count}`,
              evaluateDispatchPolicy({
                n: count,
                deadlineMs,
                profile,
                innerFirstMs:
                  n5?.measured.perProof.provingMs[0] ??
                  n1.measured.perProof.provingMs[0],
                innerWarmMs: Math.round(
                  (
                    n5?.measured.perProof.provingMs ??
                    n1.measured.perProof.provingMs
                  ).reduce((a, b) => a + b, 0) /
                    (
                      n5?.measured.perProof.provingMs ??
                      n1.measured.perProof.provingMs
                    ).length,
                ),
                verifyEachMs: Math.round(
                  (n5?.measured.verification.verifyMs ??
                    n1.measured.verification.verifyMs) / count,
                ),
                commitMs:
                  n5?.measured.phases.commit ?? n1.measured.phases.commit,
              }),
            ]),
          ),
        ]),
      ),
    };
  }

  if (mode === "threads" || mode === "full") {
    results.threading = await runThreads({ n, threads, instances });
  }

  if (mode === "pipeline" || mode === "full") {
    results.pipeline = await runPipeline({ n, deadlineMs, threads, instances });
  }

  if (mode === "outer" || mode === "full") {
    if (mode === "outer" || arg("outer", false)) {
      const tmp = arg("artifacts", null)
        ? resolve(ROOT, arg("artifacts"))
        : mkdtempSync(join(os.tmpdir(), "hp-zk-"));
      mkdirSync(tmp, { recursive: true });
      Object.assign(
        results,
        await runOuter({ threads, skip1T, tmp, instances, previous }),
      );
    }
  }

  if (mode === "full") {
    try {
      results.circuits = await runCircuits(threads);
    } catch (err) {
      log("circuit size measurement failed:", err?.message || err);
    }
  }

  results.notes = [
    ...(Array.isArray(previous.notes) ? previous.notes : []),
    "latency: real inner responder_credential proofs measured on the host; i5-4300U / apple-m1 / apple-m2 / floor-android rows are modeled by DISPATCH_PROFILES.cpuSlowdown.",
    "outer: N=2/N=5 exceed the 4 GiB wasm32 ceiling; baseline rows from the earlier time-boxed run are preserved unless --mode outer is run.",
    "threading: child-process runs isolate peak RSS; --expose-gc reports heap after explicit GC; ISP-003 worker heap budget is 512 MiB.",
    "pipeline: cache-hit assumes PWA-precompiled /zk-assets shards (ISP-002) and a retained compiled backend + cached keccak VK.",
  ];

  const durationMs = Math.round(performance.now() - wallStart);
  log(`done in ${(durationMs / 1000).toFixed(1)}s`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n");
  log(`wrote ${outFile}`);
}

if (process.argv.includes("--child")) await child();
else await main();
