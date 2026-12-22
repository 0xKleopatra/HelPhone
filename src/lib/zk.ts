// @ts-nocheck
// Reproducibility (#590): the circuit below is the verified build artifact
// circuits/target/aegis.json, pinned by circuits/target/aegis.sha256 and
// gated in CI by scripts/verify-wasm-build.sh. Do not swap in unreviewed blobs.
// TypeScript migration: Noir/Barretenberg WASM interop types are suppressed here.
// Exported function signatures are defined (see src/types/index.ts for LocationProof, ProofZone).
// Full strict typing is tracked in a follow-up refactor.
import { StrKey } from "@stellar/stellar-sdk";
import type { LocationProof, ProofZone } from "../types/index";
import { getWasmMemoryPool } from "./wasmMemory.js";
import {
  DEFAULT_DISPATCH_DEADLINE_MS,
  FAST_PATH_MAX_PROOFS,
  FAST_PATH_PROOF_BYTES,
  FAST_PATH_INNER_PUBLIC_INPUTS,
  FAST_PATH_VK_BYTES,
  FAST_PATH_STRATEGY,
  buildFastPathBundle,
  createBackgroundAggregator,
  createDeadlineBudget,
  createPhaseTimer,
  resolveDispatchDeadlineMs,
  verifyFastPathBundle,
} from "./zkDispatch.js";
import { createFastPathProver } from "../utils/zkProver.js";
import { serializeFastPathBundle } from "./zkDispatch.js";

export * from "./zkDispatch.js";
import { addressToField } from "./zkAddress";

let _noir: {
  execute(
    inputs: Record<string, unknown>,
  ): Promise<{ witness: unknown; returnValue: unknown }>;
} | null = null;
let _backend: {
  instantiate(): Promise<void>;
  generateProof(
    w: unknown,
  ): Promise<{ proof: Uint8Array; publicInputs?: unknown }>;
  destroy?(): Promise<void>;
} | null = null;
let _Noir: (new (c: unknown) => NonNullable<typeof _noir>) | null = null;
let _UltraHonkBackend:
  | (new (
      b: string,
      opts: { threads: number; logger?: (m: string) => void },
      extra?: unknown,
    ) => NonNullable<typeof _backend>)
  | null = null;
let _circuitArtifact: { bytecode: string; debug_symbols?: string } | null =
  null;
let _proofLock: Promise<LocationProof> | null = null;

const PROVER_INIT_TIMEOUT_MS = 2 * 60 * 1000;
const PROOF_TIMEOUT_MS = 5 * 60 * 1000;
const SERVER_HEALTH_TIMEOUT_MS = 2500;
const SERVER_PROOF_TIMEOUT_MS = 10 * 60 * 1000;
const PRODUCTION_ZK_PROVER_URL = "https://helphone.onrender.com";

export const ZK_BROWSER_LIMITS = Object.freeze({
  maxConstraints: 50_000,
  maxProvingMs: 3_000,
  maxHeapDeltaBytes: 256 * 1024 * 1024,
});

export function assessBrowserProvingFeasibility(profile: { constraints: number; provingMs: number; heapDeltaBytes: number }) {
  const reasons: string[] = [];
  if (profile.constraints > ZK_BROWSER_LIMITS.maxConstraints) reasons.push("constraint-budget");
  if (profile.provingMs > ZK_BROWSER_LIMITS.maxProvingMs) reasons.push("latency-budget");
  if (profile.heapDeltaBytes > ZK_BROWSER_LIMITS.maxHeapDeltaBytes) reasons.push("memory-budget");
  return { feasible: reasons.length === 0, strategy: reasons.length ? "server" : "browser", reasons };
}

function normalizeBase64(input: string, label = "Base64 value") {
  if (typeof input !== "string") {
    throw new Error(`${label} must be a string.`);
  }

  let value = input.trim();
  const commaIndex = value.indexOf(",");
  if (
    commaIndex !== -1 &&
    /^data:.*;base64/i.test(value.slice(0, commaIndex))
  ) {
    value = value.slice(commaIndex + 1);
  }

  value = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");

  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error(`${label} contains invalid Base64 characters.`);
  }

  const remainder = value.length % 4;
  if (remainder === 1) {
    throw new Error(`${label} has an invalid Base64 length.`);
  }
  if (remainder > 0) {
    value += "=".repeat(4 - remainder);
  }

  return value;
}

export function decodeBase64Bytes(input: string, label?: string): Uint8Array {
  const normalized = normalizeBase64(input, label);
  const binary = atob(normalized);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function decodeBase64Utf8(input: string, label?: string): string {
  return new TextDecoder().decode(decodeBase64Bytes(input, label));
}

async function getCircuitArtifact() {
  if (_circuitArtifact) return _circuitArtifact;
  const manifestResponse = await fetch("/zk-assets/aegis.manifest.json", { cache: "force-cache" });
  if (!manifestResponse.ok) throw new Error("Sharded ZK assets are missing; run npm run zk:shard");
  const manifest = await manifestResponse.json();
  if (manifest.version !== 1 || !Array.isArray(manifest.chunks)) throw new Error("Invalid aegis shard manifest");
  const decoder = new TextDecoder();
  let jsonText = "";
  let totalBytes = 0;
  for (const chunk of manifest.chunks) {
    if (!/^aegis\.chunk\d{4}$/.test(chunk.file)) throw new Error("Invalid aegis shard name");
    const response = await fetch(`/zk-assets/${chunk.file}`, { cache: "force-cache" });
    if (!response.ok || !response.body) throw new Error(`Unable to load circuit shard ${chunk.file}`);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.byteLength;
    }
    if (size !== chunk.bytes) throw new Error(`Incorrect size for circuit shard ${chunk.file}`);
    totalBytes += size;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== chunk.sha256) throw new Error(`Integrity check failed for circuit shard ${chunk.file}`);
    jsonText += decoder.decode(bytes, { stream: true });
  }
  if (totalBytes !== manifest.bytes) throw new Error("Incorrect total size for circuit artifact");
  jsonText += decoder.decode();
  const circuit = JSON.parse(jsonText);
  _circuitArtifact = {
    ...circuit,
    bytecode: normalizeBase64(circuit.bytecode, "ZK circuit bytecode"),
    debug_symbols: circuit.debug_symbols
      ? normalizeBase64(circuit.debug_symbols, "ZK circuit debug symbols")
      : circuit.debug_symbols,
  };
  return _circuitArtifact;
}

function createBarretenbergLogger(
  onLog: (msg: string) => void,
): (message: string) => void {
  const seen = new Set();
  return (message) => {
    const text = String(message || "");
    let mapped = "";

    if (/Fetching bb wasm/i.test(text)) mapped = "Loading Barretenberg WASM";
    else if (/Compiling bb wasm/i.test(text))
      mapped = "Compiling Barretenberg WASM";
    else if (/Compilation of bb wasm complete/i.test(text))
      mapped = "Barretenberg WASM ready";
    else if (/Initializing bb wasm/i.test(text))
      mapped = "Starting Barretenberg prover worker";
    else if (/Creating .* worker threads/i.test(text))
      mapped = "Starting Barretenberg worker threads";
    else if (/Falling back to one thread/i.test(text))
      mapped = "Using single-thread prover mode";

    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      onLog(mapped);
    }
  };
}

function elapsedSeconds(startedAt: number): number {
  const now =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  return Math.round((now - startedAt) / 1000);
}

async function runWithProgress<T>(
  label: string,
  task: () => Promise<T>,
  {
    onLog,
    timeoutMs,
    firstProgressMs = 8000,
    progressEveryMs = 15000,
    progressMessage,
  }: {
    onLog: (m: string) => void;
    timeoutMs: number;
    firstProgressMs?: number;
    progressEveryMs?: number;
    progressMessage: (s: number) => string;
  },
): Promise<T> {
  const startedAt =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  let done = false;
  let progressInterval = null;
  let timeoutId = null;

  const firstProgress = setTimeout(() => {
    if (done) return;
    onLog(progressMessage(elapsedSeconds(startedAt)));
    progressInterval = setInterval(() => {
      if (!done) onLog(progressMessage(elapsedSeconds(startedAt)));
    }, progressEveryMs);
  }, firstProgressMs);

  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      if (!done) {
        reject(
          new Error(
            `${label} timed out after ${Math.round(timeoutMs / 1000)} seconds. Check your connection to crs.aztec.network and try again.`,
          ),
        );
      }
    }, timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve().then(task), timeout]);
  } finally {
    done = true;
    clearTimeout(firstProgress);
    if (timeoutId) clearTimeout(timeoutId);
    if (progressInterval) clearInterval(progressInterval);
  }
}

async function resetBackend(): Promise<void> {
  const backend = _backend;
  _backend = null;
  _proofLock = null;
  if (backend && typeof backend.destroy === "function") {
    try {
      await backend.destroy();
    } catch {}
  }
}

function getThreadCount(): number {
  const available =
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 4;
  return Math.max(1, Math.min(available, 8));
}

async function init(onLog: (m: string) => void = () => {}): Promise<void> {
  if (_noir && _backend) return;
  if (typeof globalThis.Buffer === "undefined") {
    const { Buffer } = await import("buffer");
    globalThis.Buffer = Buffer;
  }
  if (!_Noir) {
    ({ Noir: _Noir } = await import("@noir-lang/noir_js"));
  }
  if (!_UltraHonkBackend) {
    ({ UltraHonkBackend: _UltraHonkBackend } = await import("@aztec/bb.js"));
  }
  const artifact = await getCircuitArtifact();
  _backend = new _UltraHonkBackend(
    artifact.bytecode,
    { threads: getThreadCount(), logger: createBarretenbergLogger(onLog) },
    { recursive: false },
  );
  _noir = new _Noir(artifact);
}

export async function warmProver(
  onLog: (m: string) => void = () => {},
): Promise<void> {
  if (isProverReady()) return;
  await init(onLog);
  onLog("Downloading CRS (cached after first run)");
  await _backend.instantiate();
  onLog("Prover ready");
}

export function isProverReady(): boolean {
  return (
    _backend !== null &&
    _noir !== null &&
    _proofLock === null &&
    _backend &&
    typeof _backend.generateProof === "function"
  );
}

// BN254 scalar field prime
const FIELD_PRIME =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

// stored_lon = floor(lon * 1e7) + 1_800_000_000
// stored_lat = floor(lat * 1e7) +   900_000_000
function encodeLngNumber(lng: number): number {
  return Math.floor(lng * 1e7) + 1_800_000_000;
}

function encodeLatNumber(lat: number): number {
  return Math.floor(lat * 1e7) + 900_000_000;
}

function encodeLng(lng: number): string {
  return String(encodeLngNumber(lng));
}

function encodeLat(lat: number): string {
  return String(encodeLatNumber(lat));
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function buildLocationProofZone({
  lat,
  lng,
  radiusMeters = 3000,
}: {
  lat: number;
  lng: number;
  radiusMeters?: number;
}): ProofZone {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error("A valid location is required to build a ZK proof zone.");
  }

  const safeRadius = Number.isFinite(radiusMeters)
    ? Math.max(250, Math.min(radiusMeters, 25000))
    : 3000;
  const latDelta = safeRadius / 111_320;
  const lngScale = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const lngDelta = safeRadius / (111_320 * lngScale);

  const boxXMin = clampInt(encodeLngNumber(lng - lngDelta), 0, 3_600_000_000);
  const boxXMax = clampInt(encodeLngNumber(lng + lngDelta), 0, 3_600_000_000);
  const boxYMin = clampInt(encodeLatNumber(lat - latDelta), 0, 1_800_000_000);
  const boxYMax = clampInt(encodeLatNumber(lat + latDelta), 0, 1_800_000_000);

  return {
    boxXMin: String(boxXMin),
    boxXMax: String(boxXMax),
    boxYMin: String(boxYMin),
    boxYMax: String(boxYMax),
    radiusMeters: safeRadius,
    center: { lat, lng },
  };
}

function normalizeZone(zone: Partial<ProofZone> | null | undefined): ProofZone {
  if (!zone) {
    return {
      boxXMin: "0",
      boxXMax: "3600000000",
      boxYMin: "0",
      boxYMax: "1800000000",
      radiusMeters: null,
      center: null,
    };
  }

  for (const key of ["boxXMin", "boxXMax", "boxYMin", "boxYMax"]) {
    if (
      zone[key] === undefined ||
      zone[key] === null ||
      !Number.isFinite(Number(zone[key]))
    ) {
      throw new Error(`Invalid ZK proof zone: ${key} is required.`);
    }
  }

  return {
    boxXMin: String(Math.trunc(Number(zone.boxXMin))),
    boxXMax: String(Math.trunc(Number(zone.boxXMax))),
    boxYMin: String(Math.trunc(Number(zone.boxYMin))),
    boxYMax: String(Math.trunc(Number(zone.boxYMax))),
    radiusMeters: zone.radiusMeters ?? null,
    center: zone.center ?? null,
  };
}

export function shortProofId(value: unknown): string {
  const text = String(value || "");
  if (text.length <= 18) return text;
  return `${text.slice(0, 10)}...${text.slice(-6)}`;
}

// Persist secret per browser so nullifier is reproducible across sessions
function getOrCreateSecret(): string {
  const KEY = "hp_zk_secret";
  const stored = localStorage.getItem(KEY);
  if (stored) return stored;
  const bytes = crypto.getRandomValues(new Uint8Array(31)); // 248 bits < BN254 prime
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  const secret = String(value % FIELD_PRIME);
  localStorage.setItem(KEY, secret);
  return secret;
}

// Build 224-byte public inputs buffer for aegis_vault.claim_aid (7 × 32-byte BE fields)
// Layout: box_x_min | box_x_max | box_y_min | box_y_max | campaign_id | recipient_address | nullifier
function buildPublicInputsBytes(
  boxXMin: string,
  boxXMax: string,
  boxYMin: string,
  boxYMax: string,
  campaignId: string,
  recipientField: string,
  nullifier: string,
): Uint8Array {
  const fields = [
    BigInt(boxXMin),
    BigInt(boxXMax),
    BigInt(boxYMin),
    BigInt(boxYMax),
    BigInt(campaignId),
    BigInt(recipientField),
    BigInt(nullifier),
  ];
  const buf = new Uint8Array(224);
  fields.forEach((f, i) => {
    const hex = f.toString(16).padStart(64, "0");
    for (let j = 0; j < 32; j++) {
      buf[i * 32 + j] = parseInt(hex.slice(j * 2, j * 2 + 2), 16);
    }
  });
  return buf;
}

function buildCampaignPrefix(publicInputsBytes: Uint8Array): Uint8Array {
  return publicInputsBytes.slice(0, 160);
}

/**
 * Generate a ZK location proof through the local prover server.
 * Browser proving is available only when VITE_ZK_BROWSER_FALLBACK=true.
 *
 * @param {{ lat: number, lng: number, campaignId?: string, recipientAddress: string, zone?: object }} opts
 * @returns {{ proof: Uint8Array, publicInputsBytes: Uint8Array, nullifier: string }}
 */
export async function generateLocationProof({
  lat,
  lng,
  campaignId = "1",
  recipientAddress,
  zone,
  onLog = () => {},
}: {
  lat: number;
  lng: number;
  campaignId?: string;
  recipientAddress: string;
  zone?: Partial<ProofZone>;
  onLog?: (m: string) => void;
}): Promise<LocationProof> {
  const proverUrl = resolveProverUrl();
  const allowBrowserFallback =
    import.meta.env.VITE_ZK_BROWSER_FALLBACK === "true";
  const proofZone = normalizeZone(zone);

  if (proverUrl) {
    try {
      return await _requestServerProof({
        lat,
        lng,
        campaignId,
        recipientAddress,
        zone: proofZone,
        onLog,
        proverUrl,
      });
    } catch (err: unknown) {
      if (!allowBrowserFallback) {
        onLog("ZK prover server is not available");
        const hint = import.meta.env.PROD
          ? "Set VITE_ZK_PROVER_URL to your hosted ZK prover (see README → Deploy)."
          : "Start the app with npm run dev so the local prover server is running.";
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}. ${hint}`,
        );
      }
      onLog(
        `Server prover: ${err instanceof Error ? err.message : String(err)}. Falling back to browser because VITE_ZK_BROWSER_FALLBACK=true.`,
      );
    }
  }

  if (_proofLock) {
    onLog("Proof already in progress — waiting for it to complete");
    return _proofLock;
  }

  _proofLock = _browserProof({
    lat,
    lng,
    campaignId,
    recipientAddress,
    zone: proofZone,
    onLog,
  });

  try {
    return await _proofLock;
  } finally {
    _proofLock = null;
  }
}

function resolveProverUrl(): string {
  const configured = (import.meta.env.VITE_ZK_PROVER_URL || "").trim();
  const url = configured || "/zk";
  if (import.meta.env.PROD && url === "/zk") {
    return PRODUCTION_ZK_PROVER_URL;
  }
  return url.replace(/\/$/, "");
}

async function _requestServerProof({
  lat,
  lng,
  campaignId = "1",
  recipientAddress,
  zone,
  onLog = () => {},
  proverUrl,
}: {
  lat: number;
  lng: number;
  campaignId?: string;
  recipientAddress: string;
  zone: ProofZone;
  onLog: (m: string) => void;
  proverUrl: string;
}): Promise<LocationProof> {
  onLog("Checking ZK prover server");
  await _checkServerProver(proverUrl, onLog);
  onLog("Requesting proof from ZK prover server");
  const secretId = getOrCreateSecret();
  const recipientField = addressToField(recipientAddress);

  const inputs = {
    user_x: encodeLng(lng),
    user_y: encodeLat(lat),
    secret_id: secretId,
    box_x_min: zone.boxXMin,
    box_x_max: zone.boxXMax,
    box_y_min: zone.boxYMin,
    box_y_max: zone.boxYMax,
    campaign_id: campaignId,
    recipient_address: recipientField,
  };

  const res = await fetchWithTimeout(
    proverEndpoint(proverUrl, "/prove"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inputs }),
    },
    SERVER_PROOF_TIMEOUT_MS,
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Server returned ${res.status}`);
  }
  const data = await res.json();
  if (!data.success) throw new Error(data.error || "Server prover failed");

  const proof = hexToUint8Array(data.proof);
  const nullifier = data.nullifier;
  const publicInputsBytes = buildPublicInputsBytes(
    inputs.box_x_min,
    inputs.box_x_max,
    inputs.box_y_min,
    inputs.box_y_max,
    campaignId,
    recipientField,
    nullifier,
  );

  onLog("Proof received from server");
  return {
    proof,
    publicInputsBytes,
    publicInputsPrefix: buildCampaignPrefix(publicInputsBytes),
    nullifier,
    zone,
  };
}

async function _checkServerProver(
  proverUrl: string,
  onLog: (m: string) => void,
): Promise<void> {
  let res;
  try {
    res = await fetchWithTimeout(
      proverEndpoint(proverUrl, "/health"),
      { cache: "no-store" },
      SERVER_HEALTH_TIMEOUT_MS,
    );
  } catch {
    throw new Error("ZK prover server is unreachable");
  }

  if (!res.ok) {
    throw new Error(`ZK prover health check returned ${res.status}`);
  }

  const data = await res.json().catch(() => ({}));
  if (data.ready) {
    onLog("ZK prover is ready");
  } else {
    onLog("ZK prover is warming up; first run downloads CRS once");
  }
}

function proverEndpoint(proverUrl: string, path: string): string {
  if (proverUrl.endsWith("/zk")) return `${proverUrl}${path}`;
  return `${proverUrl}/zk${path}`;
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 30000,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err: unknown) {
    if ((err instanceof Error ? err.name : "") === "AbortError") {
      throw new Error(
        `Request timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

function hexToUint8Array(hex: unknown): Uint8Array {
  if (typeof hex !== "string") throw new Error("expected hex string");
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function _browserProof({
  lat,
  lng,
  campaignId = "1",
  recipientAddress,
  zone,
  onLog = () => {},
}: {
  lat: number;
  lng: number;
  campaignId?: string;
  recipientAddress: string;
  zone: ProofZone;
  onLog: (m: string) => void;
}): Promise<LocationProof> {
  onLog("Loading ZK circuit artifacts");
  await init(onLog);

  onLog("Validating Stellar wallet address");
  if (!recipientAddress || !StrKey.isValidEd25519PublicKey(recipientAddress)) {
    throw new Error(
      "Connect a valid Stellar wallet before generating the proof.",
    );
  }

  onLog("Preparing private location inputs");
  const secretId = getOrCreateSecret();
  const recipientField = addressToField(recipientAddress);

  const inputs = {
    user_x: encodeLng(lng),
    user_y: encodeLat(lat),
    secret_id: secretId,
    box_x_min: zone.boxXMin,
    box_x_max: zone.boxXMax,
    box_y_min: zone.boxYMin,
    box_y_max: zone.boxYMax,
    campaign_id: campaignId,
    recipient_address: recipientField,
  };

  onLog("Executing Noir circuit witness");
  // WASM memory pooling: recycle buffers across runs to avoid re-allocating WASM memory
  const memPool = getWasmMemoryPool();
  let witnessBuf: ArrayBuffer | null = null;
  let proofScratch: ArrayBuffer | null = null;
  try { witnessBuf = memPool.allocate(256 * 1024); proofScratch = memPool.allocate(2 * 1024 * 1024); } catch {}
  const { witness, returnValue } = await _noir.execute(inputs);
  if (witnessBuf) memPool.release(witnessBuf);

  onLog("Preparing Barretenberg prover");
  try {
    await runWithProgress(
      "Barretenberg prover setup",
      () => _backend.instantiate(),
      {
        onLog,
        timeoutMs: PROVER_INIT_TIMEOUT_MS,
        firstProgressMs: 7000,
        progressEveryMs: 12000,
        progressMessage: (seconds) =>
          `Still preparing prover (${seconds}s). First run downloads and caches CRS data.`,
      },
    );
  } catch (err: unknown) {
    await resetBackend();
    throw err;
  }
  onLog("Barretenberg prover ready");

  onLog("Generating UltraHonk proof");
  let proofResult;
  try {
    proofResult = await runWithProgress(
      "UltraHonk proof generation",
      () => _backend.generateProof(witness),
      {
        onLog,
        timeoutMs: PROOF_TIMEOUT_MS,
        firstProgressMs: 10000,
        progressEveryMs: 20000,
        progressMessage: (seconds) =>
          `Still generating UltraHonk proof (${seconds}s). Keep this tab open.`,
      },
    );
  } catch (err: unknown) {
    if (proofScratch) try { memPool.release(proofScratch); } catch {}
    await resetBackend();
    throw err;
  }
  const { proof, publicInputs } = proofResult;
  if (proofScratch) try { memPool.release(proofScratch); } catch {}
  onLog("UltraHonk proof generated");

  // returnValue is the nullifier (field element)
  const nullifier =
    typeof returnValue === "string" ? returnValue : String(returnValue);

  const publicInputsBytes = buildPublicInputsBytes(
    zone.boxXMin,
    zone.boxXMax,
    zone.boxYMin,
    zone.boxYMax,
    campaignId,
    recipientField,
    nullifier,
  );

  onLog("Packing public inputs for Stellar");

  return {
    proof,
    publicInputsBytes,
    publicInputsPrefix: buildCampaignPrefix(publicInputsBytes),
    nullifier,
    publicInputs,
    zone,
  };
}

// ---------------------------------------------------------------------------
// Dispatch fast path (#605): prove tiny inner credentials on-device, verify
// them locally with a cached keccak VK, commit a deterministic bundle digest,
// and hand the bundle to a background aggregator without awaiting it.
// ---------------------------------------------------------------------------

let _fastCircuitArtifact = null
let _backgroundAggregator = null

async function getFastPathCircuitArtifact() {
  if (_fastCircuitArtifact) return _fastCircuitArtifact
  const circuitModule = await import('../../circuits/responder_credential/target/responder_credential.json')
  const circuit = circuitModule.default || circuitModule
  _fastCircuitArtifact = {
    ...circuit,
    bytecode: normalizeBase64(circuit.bytecode, 'Fast-path circuit bytecode'),
    debug_symbols: circuit.debug_symbols
      ? normalizeBase64(circuit.debug_symbols, 'Fast-path circuit debug symbols')
      : circuit.debug_symbols,
  }
  return _fastCircuitArtifact
}

export function getBackgroundAggregator(options = {}) {
  if (!_backgroundAggregator) {
    _backgroundAggregator = createBackgroundAggregator({
      submit: options.submit || defaultBackgroundSubmit,
      ...options,
    })
  }
  return _backgroundAggregator
}

function defaultBackgroundSubmit(bundle) {
  const url = (import.meta.env.VITE_ZK_AGGREGATION_URL || '').trim()
  if (!url) return Promise.resolve({ queuedLocally: true, commitment: bundle?.commitment })
  if (typeof fetch !== 'function') return Promise.resolve({ queuedLocally: true })
  return fetch(`${url.replace(/\/+$/, '')}/aggregate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      commitment: bundle?.commitment,
      proofCount: bundle?.proofCount,
      bundle: bundle ? serializeFastPathBundle(bundle) : null,
    }),
  }).then(res => ({ status: res.status, ok: res.ok, commitment: bundle?.commitment }))
}

export function resetBackgroundAggregator() {
  _backgroundAggregator = null
}

export async function flushBackgroundAggregation() {
  if (!_backgroundAggregator) return []
  return _backgroundAggregator.flush()
}

/**
 * Prove and verify N responder_credential instances on-device, build the
 * commitment-committed fast-path bundle and enqueue it for background
 * aggregation. The background aggregation promise is never awaited here.
 *
 * @param {{ instances: object[], deadlineMs?: number, threads?: number,
 *           aggregator?: object, onLog?: (msg: string) => void,
 *           source?: string, now?: () => number }} opts
 */
export async function generateFastPathBundle({
  instances,
  deadlineMs = resolveDispatchDeadlineMs(),
  threads,
  aggregator = null,
  onLog = () => {},
  source = 'responder',
  now = () => Date.now(),
} = {}) {
  if (!Array.isArray(instances) || instances.length === 0) {
    throw new Error('generateFastPathBundle requires at least one credential instance')
  }
  if (instances.length > FAST_PATH_MAX_PROOFS) {
    throw new Error(`Fast-path bundle accepts at most ${FAST_PATH_MAX_PROOFS} proofs, got ${instances.length}`)
  }
  const resolvedDeadline = resolveDispatchDeadlineMs(deadlineMs)
  const budget = createDeadlineBudget(resolvedDeadline, { now })
  const timer = createPhaseTimer({ now: () => (typeof performance !== 'undefined' && performance.now ? performance.now() : now()) })

  const artifact = await timer.measure('download', () => getFastPathCircuitArtifact())
  const prover = createFastPathProver({ innerCircuit: artifact, threads })
  try {
    // Compiling/instantiating the backend and fetching the cached VK are the
    // cold-start cost; cache-hit runs reuse these objects.
    await timer.measure('compile', () => prover.warm())
    const proofs = []
    const witnessMs = []
    const proveMs = []
    for (let i = 0; i < instances.length; i++) {
      if (budget.expired()) {
        throw new Error(`ZK dispatch deadline exceeded after ${budget.elapsedMs()}ms (limit ${resolvedDeadline}ms)`)
      }
      onLog(`Proving responder credential ${i + 1}/${instances.length}`)
      const timed = await prover.proveWithTiming(instances[i])
      timer.record('witness', timed.timings.witnessMs)
      timer.record('proving', timed.timings.proveMs)
      witnessMs.push(Math.round(timed.timings.witnessMs))
      proveMs.push(Math.round(timed.timings.proveMs))
      proofs.push({ proof: timed.proof, publicInputs: timed.publicInputs })
    }
    const bundle = await timer.measure('commit', () =>
      buildFastPathBundle({ proofs, deadlineMs: resolvedDeadline, source }),
    )
    onLog('Verifying inner proofs with cached keccak VK')
    const verification = await timer.measure('verify', () =>
      verifyFastPathBundle(bundle, {
        verifyInner: pd => prover.verify(pd),
        deadlineMs: resolvedDeadline,
        startedAt: budget.startedAt,
        now,
      }),
    )
    if (!verification.ok) {
      throw new Error(
        `Fast-path proof verification failed: ${verification.failure || `${verification.failed}/${verification.total} invalid`}`,
      )
    }
    if (budget.expired() || !verification.withinDeadline) {
      throw new Error(`ZK dispatch deadline exceeded after ${budget.elapsedMs()}ms (limit ${resolvedDeadline}ms)`)
    }
    const agg = aggregator || getBackgroundAggregator()
    const queued = agg.enqueue(bundle)
    onLog(`Fast-path bundle ready (${bundle.proofCount} proofs, commitment ${String(bundle.commitment).slice(0, 12)}…); background aggregation ${queued.status}`)
    const timing = timer.snapshot()
    return {
      bundle,
      verification,
      commitment: bundle.commitment,
      proofCount: bundle.proofCount,
      deadlineMs: resolvedDeadline,
      elapsedMs: budget.elapsedMs(),
      budgetRemainingMs: budget.remainingMs(),
      meetsDeadline: budget.elapsedMs() <= resolvedDeadline,
      strategy: FAST_PATH_STRATEGY,
      fastPath: true,
      witnessMs,
      proveMs,
      timing,
      backgroundAggregation: queued,
    }
  } finally {
    await prover.destroy().catch(() => {})
  }
}
