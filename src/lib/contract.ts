// @ts-nocheck
// TypeScript migration: complex Stellar SDK interop types are suppressed here.
// Individual exported functions carry typed signatures (see src/types/index.ts).
// Full strict typing is tracked in a follow-up refactor.
import {
  rpc,
  Contract,
  TransactionBuilder,
  Operation,
  Transaction,
  Account,
  Keypair,
  nativeToScVal,
  scValToNative,
  Networks,
  BASE_FEE,
  StrKey,
} from "@stellar/stellar-sdk";
import { parseEndpointList } from "./networkEstimator";
import { createNetworkTransport } from "../services/networkTransport";
import { currentOrigin, resolveEndpoint } from "./endpointDefaults";
import { initRpcHealth, reportRpcFailure } from "./rpcHealth";
import { toAssetRow, toAmount, classifyOracleError, ORACLE_ERROR_MESSAGES } from "./treasury";
import type {
  HelpRequest,
  Responder,
  RankingEntry,
  RequestStatus,
} from "../types/index";
import {
  getCachedFootprintTemplate,
  buildSorobanTransaction,
  summarizeFootprint,
} from "./footprint";
import { createTxBatcher, SorobanBudgetExceededError } from "./txBatcher";
import { simulateAssembleSignSubmit, SorobanTxError } from "./sorobanTx";
import { executeGrantCascade as runGrantCascade } from "./grantCascade";
import { requireCascadeContractIds } from "./env";
import { pinActiveRpcUrl, clearPinnedRpcUrl, noteRpcFailover } from "./rpcHealth";
import { applyRemoteFootprintEpoch } from "./footprint";
import { estimateSorobanStorageBudget } from "../services/sorobanStorageBudget.js";
import { verificationWindow } from "./ringBuffer";
import { isEncryptedEnvelope } from "./crypto";
import { validateZone } from "./privacy";

/** Validate a Stellar Soroban contract ID (strkey 'C...' with CRC16 checksum).
 *  Throws immediately with a clear message instead of letting a malformed ID
 *  silently propagate into RPC calls, where it would surface later as an
 *  opaque simulation/network failure. */
export function assertValidContractId(id, label) {
  if (typeof id !== "string" || !StrKey.isValidContract(id)) {
    throw new Error(
      `${label} is not a valid Stellar contract ID: ${JSON.stringify(id)}`,
    );
  }
  return id;
}

const DEFAULT_CONTRACT_ID = assertValidContractId(
  "CDP5XZ7UYCGSQBYRDYM2OEAUQJULBZPULSQXK7LGNAJTRXRG3VHZLSHY",
  "DEFAULT_CONTRACT_ID",
);

const MAX_PROOF_BYTES = 1024 * 1024;
const MAX_ACTIVE_REQUEST_IDS = 500;
const MAX_ACTIVE_REQUESTS_PAGE = 100;

const ACTIVE_NETWORK_STORAGE_KEY = "helphone:active-network";
const WALLET_ADDRESS_STORAGE_KEY = "helphone:wallet-address";
const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";

// ── Wallet persistence (#160) ──────────────────────────────────────────────
// Persists the wallet connection address to localStorage so the session
// survives page reloads. The SDK reconnection is handled by the caller.

/** Save wallet address to localStorage. Silently ignores storage failures. */
export function saveWalletAddress(address) {
  if (typeof address !== "string" || !address) return;
  try {
    window.localStorage?.setItem(WALLET_ADDRESS_STORAGE_KEY, address);
  } catch {
    // Storage quota exceeded or unavailable — non-critical
  }
}

/** Load previously saved wallet address from localStorage, or empty string. */
export function loadWalletAddress() {
  try {
    return window.localStorage?.getItem(WALLET_ADDRESS_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

/** Remove saved wallet address from localStorage. */
export function clearWalletAddress() {
  try {
    window.localStorage?.removeItem(WALLET_ADDRESS_STORAGE_KEY);
  } catch {
    // Non-critical
  }
}

export const HELPHONE_NETWORKS = {
  testnet: {
    label: "Testnet",
    networkPassphrase: Networks.TESTNET,
    rpcUrl:
      import.meta.env?.VITE_STELLAR_TESTNET_RPC_URL ||
      "https://soroban-testnet.stellar.org",
    horizonUrl:
      import.meta.env?.VITE_STELLAR_TESTNET_HORIZON_URL ||
      "https://horizon-testnet.stellar.org",
    contractId:
      import.meta.env?.VITE_HELPHONE_TESTNET_CONTRACT_ID ||
      import.meta.env?.VITE_HELPHONE_CONTRACT_ID ||
      DEFAULT_CONTRACT_ID,
    friendbotUrl: import.meta.env?.VITE_FRIENDBOT_URL || DEFAULT_FRIENDBOT_URL,
  },
  futurenet: {
    label: "Futurenet",
    networkPassphrase: Networks.FUTURENET,
    rpcUrl:
      import.meta.env?.VITE_STELLAR_FUTURENET_RPC_URL ||
      "https://rpc-futurenet.stellar.org",
    horizonUrl:
      import.meta.env?.VITE_STELLAR_FUTURENET_HORIZON_URL ||
      "https://horizon-futurenet.stellar.org",
    contractId:
      import.meta.env?.VITE_HELPHONE_FUTURENET_CONTRACT_ID ||
      DEFAULT_CONTRACT_ID,
    friendbotUrl: import.meta.env?.VITE_FUTURENET_FRIENDBOT_URL || "",
  },
  mainnet: {
    label: "Mainnet",
    networkPassphrase: Networks.PUBLIC,
    rpcUrl:
      import.meta.env?.VITE_STELLAR_MAINNET_RPC_URL ||
      "https://mainnet.sorobanrpc.com",
    horizonUrl:
      import.meta.env?.VITE_STELLAR_MAINNET_HORIZON_URL ||
      "https://horizon.stellar.org",
    contractId:
      import.meta.env?.VITE_HELPHONE_MAINNET_CONTRACT_ID ||
      import.meta.env?.VITE_HELPHONE_CONTRACT_ID ||
      DEFAULT_CONTRACT_ID,
    friendbotUrl: "",
  },
};

function normalizeNetworkName(name) {
  return Object.prototype.hasOwnProperty.call(HELPHONE_NETWORKS, name)
    ? name
    : "testnet";
}

export function getActiveNetworkName() {
  if (typeof window !== "undefined") {
    const stored = window.localStorage?.getItem(ACTIVE_NETWORK_STORAGE_KEY);
    if (stored) return normalizeNetworkName(stored);
  }
  return normalizeNetworkName(
    import.meta.env?.VITE_STELLAR_NETWORK || "testnet",
  );
}

export function setActiveNetworkName(name) {
  const normalized = normalizeNetworkName(name);
  if (typeof window !== "undefined") {
    window.localStorage?.setItem(ACTIVE_NETWORK_STORAGE_KEY, normalized);
  }
  return normalized;
}

export function getActiveNetworkConfig() {
  const name = getActiveNetworkName();
  return { name, ...HELPHONE_NETWORKS[name] };
}

const ACTIVE_NETWORK = getActiveNetworkConfig();
const CONTRACT_ID = assertValidContractId(
  ACTIVE_NETWORK.contractId,
  "CONTRACT_ID",
);
const DAO_CONTRACT_ID = import.meta.env?.VITE_HELPHONE_DAO_CONTRACT_ID;

function getDaoContractId() {
  if (!DAO_CONTRACT_ID) throw new Error("VITE_HELPHONE_DAO_CONTRACT_ID is not configured");
  return assertValidContractId(DAO_CONTRACT_ID, "VITE_HELPHONE_DAO_CONTRACT_ID");
}
const RPC_URL = ACTIVE_NETWORK.rpcUrl;
const FRIENDBOT_URL = ACTIVE_NETWORK.friendbotUrl;
const NETWORK = ACTIVE_NETWORK.networkPassphrase;

const RPC_TIMEOUT_MS = 30_000;
let server = new rpc.Server(RPC_URL, { timeout: RPC_TIMEOUT_MS });

// ── RPC health & failover (#539) ────────────────────────────────
// Backup Soroban RPC nodes come from a comma-separated
// VITE_STELLAR_<NETWORK>_RPC_FALLBACK_URLS (or the network-agnostic
// VITE_STELLAR_RPC_FALLBACK_URLS). The estimator probes the pool and, when the
// primary fails, swaps `server` to the lowest-latency healthy backup; it swaps
// back once the primary recovers. Probing only runs after startRpcMonitoring()
// so importing this module has no network side effects (see rpcHealth.ts).
const RPC_POOL = parseEndpointList(
  RPC_URL,
  import.meta.env?.[
    `VITE_STELLAR_${ACTIVE_NETWORK.name.toUpperCase()}_RPC_FALLBACK_URLS`
  ],
  import.meta.env?.VITE_STELLAR_RPC_FALLBACK_URLS,
);

initRpcHealth({
  endpoints: RPC_POOL,
  onChange: (url) => {
    noteRpcFailover();
    // Keep the module-level server in sync for reads, but in-flight writes
    // use the URL pinned at the start of the attempt (see sendWrite).
    server = new rpc.Server(url, { timeout: RPC_TIMEOUT_MS });
  },
});
const contract = new Contract(CONTRACT_ID);

// ── RPC Response Cache (issue #63) ──────────────────────────────
// Caches read-only contract responses to reduce RPC rate limit hits
// and deduplicate concurrent identical requests into a single promise.
const _requestCache = new Map();
const _requestPromises = new Map();
const CACHE_TTL = {
  short: 5_000,
  long: 60_000,
};

function _getCacheKey(method, args) {
  return `${method}:${JSON.stringify(args)}`;
}

function _getCachedValue(key) {
  const entry = _requestCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.timestamp > entry.ttl) {
    _requestCache.delete(key);
    return undefined;
  }
  return entry.value;
}

async function _withCache(method, args, ttl, fetchFn) {
  const key = _getCacheKey(method, args);
  const cached = _getCachedValue(key);
  if (cached !== undefined) {
    return cached;
  }
  if (_requestPromises.has(key)) {
    return _requestPromises.get(key);
  }
  const promise = fetchFn()
    .then((result) => {
      _requestCache.set(key, { value: result, timestamp: Date.now(), ttl });
      _requestPromises.delete(key);
      return result;
    })
    .catch((err) => {
      _requestPromises.delete(key);
      throw err;
    });
  _requestPromises.set(key, promise);
  return promise;
}

// ── Coordinate encoding ─────────────────────────────────────────
// The contract stores lat/lng as fixed-point i32: degrees * COORD_SCALE.
const COORD_SCALE = 1_000_000;
const LAT_MIN = -90;
const LAT_MAX = 90;
const LNG_MIN = -180;
const LNG_MAX = 180;
const LNG_SPAN = LNG_MAX - LNG_MIN;
// Bounds of the on-chain i32 the scaled value has to fit into.
const I32_MIN = -2_147_483_648;
const I32_MAX = 2_147_483_647;

/** Safely convert a Soroban contract value to a JavaScript number without precision loss.
 *  Handles BigInt, number, and string inputs. Returns NaN for unconvertible values. */
function safeToNumber(val) {
  if (typeof val === "number") return val;
  if (typeof val === "bigint") {
    if (
      val > BigInt(Number.MAX_SAFE_INTEGER) ||
      val < BigInt(-Number.MAX_SAFE_INTEGER)
    ) {
      return NaN;
    }
    return Number(val);
  }
  if (typeof val === "string") return Number(val);
  return NaN;
}

/** Clamp a value into an inclusive range. */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Wrap a longitude value into [LNG_MIN, LNG_MAX]. */
function clampLng(lng) {
  if (lng < LNG_MIN || lng > LNG_MAX) {
    return ((((lng - LNG_MIN) % LNG_SPAN) + LNG_SPAN) % LNG_SPAN) + LNG_MIN;
  }
  return lng;
}

/** Decode an on-chain fixed-point coordinate into degrees. NaN if unconvertible. */
function decodeCoord(raw) {
  const num = safeToNumber(raw);
  return Number.isFinite(num) ? num / COORD_SCALE : NaN;
}

/** Decode + clamp a latitude, or null when the raw value is unusable. */
function decodeLat(raw) {
  const lat = decodeCoord(raw);
  return Number.isFinite(lat) ? clamp(lat, LAT_MIN, LAT_MAX) : null;
}

/** Decode + wrap a longitude, or null when the raw value is unusable. */
function decodeLng(raw) {
  const lng = decodeCoord(raw);
  return Number.isFinite(lng) ? clampLng(lng) : null;
}

/** Encode degrees into the fixed-point i32 the contract expects.
 *  Throws instead of silently writing a value the contract would truncate. */
function encodeCoord(value, label) {
  const scaled = Math.round(guardNaN(value, label) * COORD_SCALE);
  if (scaled < I32_MIN || scaled > I32_MAX) {
    throw new Error(
      `${label} is outside the range the contract can store (got ${value})`,
    );
  }
  return scaled;
}

// Dummy source for read-only simulations. TransactionBuilder.build() increments the
// source account's sequence number, so a single shared Account drifts once more than
// one read has run. Each simulation gets a fresh Account pinned to sequence 0 instead;
// the keypair is generated lazily so importing this module never touches crypto.
const READ_SOURCE_SEQUENCE = "0";
let _readSourceAddress = null;

function _readSource() {
  if (!_readSourceAddress) _readSourceAddress = Keypair.random().publicKey();
  return new Account(_readSourceAddress, READ_SOURCE_SEQUENCE);
}

function normalizeBase64(input, label = "Base64 value") {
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

function scv(val, opts) {
  return nativeToScVal(val, opts);
}

const PRIORITY_LEVELS = ["Low", "Medium", "High", "Critical"];

/**
 * Parse the sealed envelope the contract returned.
 *
 * The contract stores it as opaque bytes (we submit hex), so anything that
 * fails to parse is surfaced as `null` rather than crashing a map render — a
 * responder dashboard must still show the request's location and status.
 */
function parseEncryptedPayload(raw) {
  const hex = typeof raw === "string" ? raw : raw?.toString?.("hex");
  if (typeof hex !== "string" || hex.length === 0) return null;
  try {
    const envelope = JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
    return isEncryptedEnvelope(envelope) ? envelope : null;
  } catch {
    return null;
  }
}

function mapRequest(raw) {
  const STATUS = ["Pending", "Enroute", "Resolved", "Cancelled"];
  // `priority` is a client-side display concern; the contract has no such
  // field, so it is carried through from local state when present and
  // defaulted otherwise.
  const rawPriority =
    typeof raw.priority === "number"
      ? PRIORITY_LEVELS[raw.priority]
      : typeof raw.priority === "string"
        ? raw.priority
        : "Medium";
  return {
    id: raw.id ? safeToNumber(raw.id) : raw.id,
    requester: raw.requester,
    lat: decodeLat(raw.lat),
    lng: decodeLng(raw.lng),
    emergency_type: raw.emergency_type,
    // The contact number and medical notes now live *inside* this envelope,
    // sealed to the authorized responders. Decrypt locally to read them.
    encrypted_payload: parseEncryptedPayload(raw.encrypted_payload),
    status:
      STATUS[raw.status] ??
      (Array.isArray(raw.status) ? raw.status[0] : raw.status),
    priority: PRIORITY_LEVELS.includes(rawPriority) ? rawPriority : "Medium",
    created_at: safeToNumber(raw.created_at),
    resolved_at: raw.resolved_at ? safeToNumber(raw.resolved_at) : null,
  };
}

function mapResponder(raw) {
  return {
    responder: raw.responder,
    lat: decodeLat(raw.lat),
    lng: decodeLng(raw.lng),
    eta_seconds: raw.eta_seconds,
    arrived: raw.arrived,
    responded_at: safeToNumber(raw.responded_at),
  };
}

// ── Retry with exponential backoff (issue #178) ─────────────────
// Network congestion drops RPC calls; retrying blindly on contract-logic
// errors (AlreadyClaimed, WrongStatus, etc.) would just waste time since
// those can never succeed on retry, so only transient/network-shaped
// failures are retried. `err.contractCode` is set by buildContractError
// once a response has actually been parsed as an on-chain error — that
// is always non-retryable.
const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;

function isRetryableError(err) {
  if (err?.contractCode != null) return false;
  const msg = String(err?.message || err || "");
  return /fetch|network|timeout|ECONNRESET|ETIMEDOUT|502|503|504|Failed to fetch/i.test(
    msg,
  );
}

/** Runs `fn` with exponential backoff (1s, 2s, 4s, ...) on retryable
 *  failures. Aborts and rethrows (with a clearer message) once
 *  `maxAttempts` is exhausted — callers already surface thrown errors to
 *  the user (see e.g. Help.jsx's `alert(err.message)` pattern), so this
 *  is also how the user gets notified. */
async function withRetry(
  fn,
  { label = "request", maxAttempts = RETRY_MAX_ATTEMPTS } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // A network-shaped failure counts against the active RPC node so the
      // estimator can fail over without waiting for its next probe.
      if (isRetryableError(err)) reportRpcFailure();
      if (!isRetryableError(err) || attempt === maxAttempts - 1) break;
      const delayMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
      console.warn(
        `[retry] ${label} failed (attempt ${attempt + 1}/${maxAttempts}); retrying in ${delayMs}ms`,
        err?.message || err,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  if (isRetryableError(lastErr)) {
    throw new Error(
      `${label} failed after ${maxAttempts} attempts due to network congestion. Please try again.`,
    );
  }
  throw lastErr;
}

// ── Read helper ─────────────────────────────────────────────────
async function simulateRead(call) {
  return withRetry(
    async () => {
      const tx = new TransactionBuilder(_readSource(), {
        fee: BASE_FEE,
        networkPassphrase: NETWORK,
      })
        .addOperation(call)
        .setTimeout(30)
        .build();
      return await server.simulateTransaction(tx);
    },
    { label: "Reading from contract" },
  );
}

async function resolveWalletAddress(wallet, fallback = "") {
  if (fallback) return fallback;
  if (wallet?.account?.address) return wallet.account.address;
  if (typeof wallet?.getAddress === "function") {
    const { address } = await wallet.getAddress();
    return address || "";
  }
  if (typeof wallet?.fetchAddress === "function") {
    const { address } = await wallet.fetchAddress();
    return address || "";
  }
  return "";
}

// ── Reads (no wallet needed) ───────────────────────────────────

export async function getRequest(requestId) {
  const id = safeToNumber(requestId);
  if (!Number.isFinite(id) || id < 0) return null;
  return _withCache("getRequest", [id], CACHE_TTL.short, async () => {
    const sim = await simulateRead(
      contract.call("get_request", scv(id, { type: "u64" })),
    );
    if (!sim.result) return null;
    const raw = scValToNative(sim.result.retval);
    return raw ? mapRequest(raw) : null;
  });
}

export async function getResponder(requestId, index) {
  return _withCache(
    "getResponder",
    [requestId, index],
    CACHE_TTL.short,
    async () => {
      const sim = await simulateRead(
        contract.call(
          "get_responder",
          scv(Number(requestId), { type: "u64" }),
          scv(Number(index), { type: "u32" }),
        ),
      );
      if (!sim.result) return null;
      const raw = scValToNative(sim.result.retval);
      return raw ? { id: `${requestId}-${index}`, ...mapResponder(raw) } : null;
    },
  );
}

export async function getActiveRequests(max = MAX_ACTIVE_REQUEST_IDS) {
  const limit = Math.min(Math.max(Number(max) || 0, 0), MAX_ACTIVE_REQUEST_IDS);
  return _withCache("getActiveRequests", [limit], CACHE_TTL.short, async () => {
    const sim = await simulateRead(contract.call("get_active_requests"));
    if (!sim.result) return [];
    const rawIds = scValToNative(sim.result.retval);
    return rawIds.map((id) => safeToNumber(id)).slice(0, limit);
  });
}

export async function getActiveRequestsPage(cursor = 0, limit = MAX_ACTIVE_REQUESTS_PAGE) {
  const pageLimit = Math.min(
    Math.max(Number(limit) || 0, 0),
    MAX_ACTIVE_REQUESTS_PAGE,
  );
  const start = Math.max(Number(cursor) || 0, 0);
  const ids = await getActiveRequests(MAX_ACTIVE_REQUEST_IDS);
  return {
    items: ids.slice(start, start + pageLimit),
    nextCursor: start + pageLimit < ids.length ? start + pageLimit : null,
  };
}

export async function getRequestCount() {
  return _withCache("getRequestCount", [], CACHE_TTL.short, async () => {
    const sim = await simulateRead(contract.call("get_request_count"));
    if (!sim.result) return 0;
    return safeToNumber(scValToNative(sim.result.retval));
  });
}

export async function getResponderCount(requestId) {
  return _withCache(
    "getResponderCount",
    [requestId],
    CACHE_TTL.short,
    async () => {
      const sim = await simulateRead(
        contract.call(
          "get_responder_count",
          scv(Number(requestId), { type: "u64" }),
        ),
      );
      if (!sim.result) return 0;
      return scValToNative(sim.result.retval);
    },
  );
}

export async function getRanking(limit = 50, period = "All Time") {
  return _withCache("getRanking", [limit, period], CACHE_TTL.long, async () => {
    const sim = await simulateRead(contract.call("get_ranking"));
    if (!sim.result) return [];
    return scValToNative(sim.result.retval).slice(0, limit);
  });
}

/** Maintainer Vault funding stats (contracts/maintainer_vault). Returns null
 *  when VITE_MAINTAINER_VAULT_CONTRACT_ID is unset (vault not deployed). */
export async function getMaintainerFunding() {
  const id = import.meta.env?.VITE_MAINTAINER_VAULT_CONTRACT_ID;
  if (!id) return null;
  const vault = new Contract(
    assertValidContractId(id, "VITE_MAINTAINER_VAULT_CONTRACT_ID"),
  );
  return _withCache("getMaintainerFunding", [id], CACHE_TTL.long, async () => {
    const sim = await simulateRead(vault.call("stats"));
    if (!sim.result) return null;
    return scValToNative(sim.result.retval);
  });
}

// ── HelPhone DAO — open source sustainability reserve (#587) ──
// contracts/helphone_dao routes 1% of protocol transactions (SAC token) into
// a reserve and pays DAO-approved grants to dependency maintainers.

/** Basis-point cut of each gross protocol amount routed to the reserve. */
export const SUSTAINABILITY_FEE_BPS = 100;

/** Fee the DAO collects on `grossAmount` (integer stroops), rounded down to
 *  match the contract's i128 arithmetic. Returns a BigInt. */
export function computeSustainabilityFee(grossAmount) {
  const gross = BigInt(grossAmount);
  if (gross <= 0n) return 0n;
  return (gross * BigInt(SUSTAINABILITY_FEE_BPS)) / 10_000n;
}

/** Decode `get_sustainability_stats` into plain numbers for the UI. */
export function normalizeSustainabilityStats(raw) {
  if (!raw) return null;
  const toNum = (v) => {
    const n = safeToNumber(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    token: raw.token || null,
    feeBps: toNum(raw.fee_bps),
    reserve: toNum(raw.reserve),
    totalCollected: toNum(raw.total_collected),
    totalDisbursed: toNum(raw.total_disbursed),
    grantsProposed: toNum(raw.grants_proposed),
    grantsDisbursed: toNum(raw.grants_disbursed),
    maintainersFunded: toNum(raw.maintainers_funded),
  };
}

/** Decode a `MaintainerGrant` (status is a unit enum → `[name]` or `name`). */
export function normalizeMaintainerGrant(raw) {
  if (!raw) return null;
  const status = Array.isArray(raw.status) ? raw.status[0] : raw.status;
  return {
    proposalId: safeToNumber(raw.proposal_id),
    maintainer: raw.maintainer,
    package: raw.package,
    amount: safeToNumber(raw.amount),
    status: status === "Disbursed" ? "Disbursed" : "Pending",
    disbursedAt: safeToNumber(raw.disbursed_at) || null,
  };
}

function _daoContractId() {
  const id = import.meta.env?.VITE_HELPHONE_DAO_CONTRACT_ID;
  return id ? assertValidContractId(id, "VITE_HELPHONE_DAO_CONTRACT_ID") : null;
}

/** Reserve + grant statistics. Returns null when the DAO is not deployed
 *  (VITE_HELPHONE_DAO_CONTRACT_ID unset). */
export async function getSustainabilityStats() {
  const id = _daoContractId();
  if (!id) return null;
  return _withCache("getSustainabilityStats", [id], CACHE_TTL.short, async () => {
    const sim = await simulateRead(new Contract(id).call("get_sustainability_stats"));
    if (!sim.result) return null;
    return normalizeSustainabilityStats(scValToNative(sim.result.retval));
  });
}

export async function getMaintainerGrant(proposalId) {
  const id = _daoContractId();
  if (!id) return null;
  const sim = await simulateRead(
    new Contract(id).call("get_maintainer_grant", scv(BigInt(proposalId), { type: "u64" })),
  );
  if (!sim.result) return null;
  return normalizeMaintainerGrant(scValToNative(sim.result.retval));
}

async function _daoWrite(fn, args, wallet) {
  const id = _daoContractId();
  if (!id) throw new Error("VITE_HELPHONE_DAO_CONTRACT_ID not configured");
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: id,
        function: fn,
        args: args(signerAddress),
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, fn);
}

/** Open a DAO FundAllocation proposal granting `amount` stroops of the
 *  reserve token to `maintainer` for `pkg` (e.g. "npm:@stellar/stellar-sdk"). */
export async function proposeMaintainerGrant(
  maintainer,
  pkg,
  amount,
  title,
  description,
  wallet,
) {
  return _daoWrite(
    "propose_maintainer_grant",
    (signer) => [
      scv(signer, { type: "address" }),
      scv(maintainer, { type: "address" }),
      scv(pkg, { type: "string" }),
      scv(BigInt(amount), { type: "i128" }),
      scv(title, { type: "string" }),
      scv(description, { type: "string" }),
    ],
    wallet,
  );
}

/** Retry a grant left Pending because the reserve was short at execution. */
export async function disburseMaintainerGrant(proposalId, wallet) {
  return _daoWrite(
    "disburse_grant",
    () => [scv(BigInt(proposalId), { type: "u64" })],
    wallet,
  );
}

export async function getExpertVerifications(walletAddress, limit = 10) {
  if (!walletAddress) return [];
  return _withCache(
    "getExpertVerifications",
    [walletAddress, limit],
    CACHE_TTL.long,
    async () => {
      const sim = await simulateRead(
        contract.call(
          "get_expert_verifications",
          scv(walletAddress, { type: "address" }),
          scv(Number(limit), { type: "u32" }),
        ),
      );
      if (!sim.result) return [];
      return scValToNative(sim.result.retval) || [];
    },
  );
}

/** Which verification indexes are still readable for a wallet. The contract
 *  keeps only the newest `capacity` entries per wallet (#531); older ones read
 *  back as missing, so callers should page within `[oldest, total)`. */
export async function getExpertVerificationWindow(walletAddress) {
  if (!walletAddress) return null;
  return _withCache(
    "getExpertVerificationWindow",
    [walletAddress],
    CACHE_TTL.short,
    async () => {
      const readCount = async (method, ...args) => {
        const sim = await simulateRead(contract.call(method, ...args));
        return sim.result ? safeToNumber(scValToNative(sim.result.retval)) : 0;
      };
      const [total, capacity] = await Promise.all([
        readCount(
          "get_expert_verification_count",
          scv(walletAddress, { type: "address" }),
        ),
        readCount("get_expert_verification_capacity"),
      ]);
      return verificationWindow(total, capacity);
    },
  );
}

// ── Contract event stream (issue #177) ─────────────────────────
// Server-Sent Events from the local prover/events server, which itself
// polls Soroban RPC once and fans out to every connected browser (see
// server/index.js). Falls back gracefully: callers keep their own
// interval-based refresh as a backstop and just refresh sooner/less often
// depending on whether this connects.
// Production resolves against the deployed origin, never a loopback default (#927).
const EVENTS_URL = resolveEndpoint(import.meta.env?.VITE_EVENTS_URL, "/events/stream", {
  isProd: import.meta.env?.PROD === true,
  origin: currentOrigin(),
});
const EVENTS_WS_URL = import.meta.env?.VITE_EVENTS_WS_URL ||
  `${EVENTS_URL.replace(/^http/, "ws").replace(/\/events\/stream(?:\?.*)?$/, "/events/ws")}`;

/** Subscribe to contract lifecycle events. `onEvent` is called with
 *  `{ topic, ledger, id }` for each event. Returns an unsubscribe function.
 *  Never throws — a construction failure (e.g. no EventSource support)
 *  just means the caller's polling fallback keeps doing all the work. */
export function subscribeToContractEvents(onEvent) {
  let es = null;
  let ws = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let stopped = false;
  const recentIds = new Set();
  const deliver = (raw) => {
    try {
      const decoded = typeof raw === "string" ? JSON.parse(raw) : raw;
      const event = decoded?.type === "contract-event" ? decoded : decoded;
      if (decoded?.type && decoded.type !== "contract-event") return;
      if (!event || typeof event.topic !== "string" || typeof event.id !== "string" || !Number.isSafeInteger(event.ledger)) return;
      if (recentIds.has(event.id)) return;
      recentIds.add(event.id);
      if (recentIds.size > 512) recentIds.delete(recentIds.values().next().value);
      onEvent(event);
    } catch {
      // Malformed event payloads are ignored; polling remains the backstop.
    }
  };

  const openSseFallback = () => {
    if (stopped || es || typeof EventSource === "undefined") return;
    try {
      es = new EventSource(EVENTS_URL);
      es.onmessage = (message) => deliver(message.data);
      es.onerror = () => {
        // EventSource performs its own retry; the contract polling loop is a backstop.
      };
    } catch {
      es = null;
    }
  };

  const connectWebSocket = () => {
    if (stopped || typeof WebSocket === "undefined") {
      openSseFallback();
      return;
    }
    try {
      const url = new URL(EVENTS_WS_URL, window.location.href);
      const tenant = import.meta.env?.VITE_TENANT_ID;
      if (tenant) url.searchParams.set("tenant", tenant);
      ws = new WebSocket(url.toString());
      ws.onopen = () => {
        reconnectAttempt = 0;
        es?.close();
        es = null;
        ws?.send(JSON.stringify({ type: "subscribe", topics: ["RqCreated", "RqAcptd", "LocUpd", "Arrived", "Resolved", "Cancelled"] }));
      };
      ws.onmessage = (message) => deliver(message.data);
      ws.onerror = () => openSseFallback();
      ws.onclose = () => {
        ws = null;
        openSseFallback();
        if (stopped) return;
        const delay = Math.min(30_000, 500 * 2 ** reconnectAttempt++);
        reconnectTimer = window.setTimeout(connectWebSocket, delay);
      };
    } catch {
      openSseFallback();
    }
  };

  let activeTransport = null;
  try {
    activeTransport = createNetworkTransport({
      endpoints: { sse: EVENTS_URL },
      onMessage: (msg) => deliver(msg),
    });
    activeTransport.start?.();
  } catch {
    activeTransport = null;
  }
  connectWebSocket();
  return () => {
    stopped = true;
    activeTransport?.stop?.();
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    es?.close();
    ws?.close(1000, "Unsubscribed");
  };
}

/** Expose transport metrics (reconnectGapsMs, fallbacks, failures, migrationsSurvived) (#1046). */
export function getContractTransportMetrics(transport) {
  return transport?.getMetrics?.() ?? null;
}

export async function getWalletBalances(address) {
  if (!address) return [];
  return _withCache(
    "getWalletBalances",
    [address],
    CACHE_TTL.long,
    async () => {
      const url = new URL(`/accounts/${address}`, ACTIVE_NETWORK.horizonUrl);
      const response = await fetch(url.toString());

      if (!response.ok) {
        if (response.status === 404) return [];
        throw new Error("Could not load wallet balances");
      }

      const account = await response.json();
      return (account.balances || []).map((balance) => ({
        asset: balance.asset_type === "native" ? "XLM" : balance.asset_code,
        balance: Number(balance.balance),
      }));
    },
  );
}
export async function checkAccount(address) {
  if (!address) return false;
  return _withCache("checkAccount", [address], CACHE_TTL.long, async () => {
    try {
      await server.getAccount(address);
      return true;
    } catch {
      return false;
    }
  });
}

/** Build the friendbot funding URL for an address.
 *  Uses the URL API so an override that already carries a path, a trailing slash or
 *  its own query string still yields a well-formed request in every browser, rather
 *  than the `?` concatenation that only worked for the bare default host. */
function friendbotUrl(address) {
  try {
    const url = new URL(FRIENDBOT_URL);
    url.searchParams.set("addr", address);
    return url.toString();
  } catch {
    const separator = FRIENDBOT_URL.includes("?") ? "&" : "?";
    return `${FRIENDBOT_URL}${separator}addr=${encodeURIComponent(address)}`;
  }
}

export async function ensureAccountFunded(address) {
  if (!address) throw new Error("Wallet address is not available yet");
  if (await checkAccount(address)) return true;
  if (!FRIENDBOT_URL) {
    throw new Error(
      `${ACTIVE_NETWORK.label} account is not funded. Fund it before submitting transactions.`,
    );
  }

  const res = await fetch(friendbotUrl(address));
  if (!res.ok) {
    let message = "Could not fund Stellar testnet account";
    try {
      const data = await res.json();
      message = data.detail || data.title || data.error || message;
    } catch {}
    throw new Error(message);
  }

  for (let i = 0; i < 12; i++) {
    if (await checkAccount(address)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }

  throw new Error(
    "Testnet funding was requested but account is not available yet",
  );
}

// ── Aegis Vault — ZK location proof + aid claim ───────────────
const AEGIS_VAULT_ID = import.meta.env?.VITE_AEGIS_VAULT_ID || "";

export async function claimAid(
  recipient,
  publicInputsBytes,
  proofBytes,
  wallet,
) {
  if (!AEGIS_VAULT_ID)
    throw new Error(
      "VITE_AEGIS_VAULT_ID not configured — deploy aegis_vault first",
    );
  const proof = proofBytes instanceof Uint8Array ? proofBytes : new Uint8Array(proofBytes);
  if (proof.byteLength > MAX_PROOF_BYTES)
    throw new Error(`Proof is ${proof.byteLength} bytes; maximum is 1 MiB`);
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "claim_aid",
        args: [
          scv(recipient, { type: "address" }),
          nativeToScVal(
            publicInputsBytes instanceof Uint8Array
              ? publicInputsBytes
              : new Uint8Array(publicInputsBytes),
          ),
          nativeToScVal(proof),
        ],
      }),
    )
    .setTimeout(60)
    .build();
  return await sendWrite(tx, wallet, "claim_aid");
}

export async function fundZone(publicInputsPrefix, amount, wallet) {
  if (!AEGIS_VAULT_ID)
    throw new Error(
      "VITE_AEGIS_VAULT_ID not configured — deploy aegis_vault first",
    );

  const prefixBytes =
    publicInputsPrefix instanceof Uint8Array
      ? publicInputsPrefix
      : new Uint8Array(publicInputsPrefix);

  if (prefixBytes.length !== 160) {
    throw new Error("Invalid public inputs prefix length: must be exactly 160 bytes");
  }

  // Preflight against zone differential-privacy policy (#529) before submitting
  const policy = await getZonePrivacyPolicy().catch(() => null);
  if (policy && policy.enabled) {
    const readWordU64 = (offset) => {
      let val = 0n;
      for (let i = 0; i < 32; i++) {
        val = (val << 8n) | BigInt(prefixBytes[offset + i]);
      }
      return val;
    };
    const box = {
      boxXMin: String(readWordU64(0)),
      boxXMax: String(readWordU64(32)),
      boxYMin: String(readWordU64(64)),
      boxYMax: String(readWordU64(96)),
    };
    const check = validateZone(box, policy);
    if (!check.ok) {
      throw new Error(`Cannot submit fund_zone: non-compliant zone (${check.error})`);
    }
  }

  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "fund_zone",
        args: [
          scv(signerAddress, { type: "address" }),
          nativeToScVal(prefixBytes),
          scv(BigInt(amount), { type: "i128" }),
        ],
      }),
    )
    .setTimeout(60)
    .build();
  return await sendWrite(tx, wallet, "fund_zone");
}

// ── Writes (require wallet) ────────────────────────────────────

const CONTRACT_ERROR_MESSAGES = {
  create_request: {
    1: "Request was not found.",
    2: "This wallet is not authorized for that action.",
  },
  accept_request: {
    1: "This request was not found.",
    2: "This wallet is not authorized to help with this request.",
    3: "This request is no longer pending. Someone else may already be on the way.",
  },
  mark_arrived: {
    1: "This request or responder was not found.",
    2: "This wallet is not authorized to mark arrival.",
    4: "You already marked yourself as arrived.",
  },
  resolve_request: {
    1: "This request was not found.",
    2: "Only the requester can resolve this request.",
    3: "This request can only be resolved once a responder is on the way.",
  },
  cancel_request: {
    1: "This request was not found.",
    2: "Only the requester can cancel this request.",
    3: "This request can only be cancelled while it is pending.",
  },
  record_expert_verification: {
    2: "This wallet is not authorized to record the checkpoint.",
  },
  create_request_idempotent: {
    15: "This dispatch idempotency key was already used for a different request.",
  },
  accept_request_idempotent: {
    15: "This dispatch idempotency key was already used for another responder operation.",
  },
  record_expert_verification_once: {
    15: "This checkpoint idempotency key was reused for a different proof.",
  },
  propose_transfer: {
    2: "Only the current contract owner can propose an ownership transfer.",
  },
  accept_transfer: {
    2: "Only the nominated new owner can accept this transfer.",
    5: "There is no pending ownership transfer to accept.",
  },
  revoke_transfer: {
    2: "Only the current owner or nominated new owner can revoke this transfer.",
    5: "There is no pending ownership transfer to revoke.",
  },
};

function parseContractErrorCode(message) {
  const text = String(message || "");
  const match = text.match(/Contract,\s*#(\d+)/i);
  return match ? Number(match[1]) : null;
}

function buildContractError(rawError, operation) {
  const raw =
    typeof rawError === "string"
      ? rawError
      : rawError?.message || JSON.stringify(rawError);
  const contractCode = parseContractErrorCode(raw);
  const friendly = contractCode
    ? CONTRACT_ERROR_MESSAGES[operation]?.[contractCode]
    : "";
  const err = new Error(friendly || raw);
  err.contractCode = contractCode;
  err.operation = operation;
  err.rawMessage = raw;
  return err;
}

async function sendWrite(rawTx, wallet, operation = "") {
  // Pin one RPC URL for the whole simulate → restore → sign → submit attempt
  // so health failover cannot submit a simulation produced on another node.
  const pinnedUrl = pinActiveRpcUrl() || RPC_URL;
  try {
    try {
      const health = await fetch("/health/ops", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
      if (health?.footprint?.epoch != null) applyRemoteFootprintEpoch(health.footprint.epoch);
    } catch {
      // Health is advisory; TTL still bounds footprint cache lifetime.
    }
    const submitted = await simulateAssembleSignSubmit(rawTx, {
      rpcUrl: pinnedUrl,
      networkPassphrase: NETWORK,
      wallet,
      sourceAddress: rawTx.source,
      hop: operation || undefined,
    });
    return { hash: submitted.hash, ...(submitted.result as object) };
  } catch (err) {
    if (err instanceof SorobanTxError) {
      const wrapped = buildContractError(err.message, operation);
      wrapped.category = err.category;
      wrapped.hop = err.hop;
      wrapped.rpcUrl = err.rpcUrl;
      throw wrapped;
    }
    throw err;
  } finally {
    clearPinnedRpcUrl();
  }
}

function guardNaN(val, label) {
  const num = safeToNumber(val);
  if (!Number.isFinite(num)) {
    throw new Error(`${label} is invalid (got ${JSON.stringify(val)})`);
  }
  return num;
}

// ── Automated footprint assembly (#517) ─────────────────────────────────
// Functions whose storage key set is purely determined by their arguments can
// reuse a server-verified footprint template baked into the envelope. The write
// path ONLY reuses templates the inspector already cached — it never performs
// an inspection round-trip itself (that would double RPC calls and slow the
// critical submit path). Templates are produced up-front by inspectFootprint /
// warmFootprintTemplates (client pre-flight or the server inspection endpoint).
const SAFE_FOOTPRINT_FUNCTIONS = new Set([
  "mark_arrived",
  "resolve_request",
  "cancel_request",
  "propose_transfer",
  "accept_transfer",
  "revoke_transfer",
  "create_admin_proposal",
  "approve_admin_proposal",
  "execute_admin_proposal",
]);

/** Build a contract invocation, baking a cached/verified footprint in when one
 *  is already resident. Cache misses degrade gracefully to the footprint-free
 *  envelope (pre-sign simulation derives the keys as it always has). */
async function buildInvocation({ account, functionName, args, timeoutSeconds = 30, contractId = CONTRACT_ID }) {
  let template;
  if (SAFE_FOOTPRINT_FUNCTIONS.has(functionName)) {
    template = getCachedFootprintTemplate(contractId, functionName, args);
    if (template) {
      const summary = summarizeFootprint(template);
      console.debug(
        `[footprint] ${functionName}: using cached template (${summary.readOnlyCount} read / ${summary.readWriteCount} write keys, resource fee ${summary.resourceFee})`,
      );
    }
  }
  const { transaction } = buildSorobanTransaction({
    account,
    contractId,
    functionName,
    args,
    template,
    networkPassphrase: NETWORK,
    timeoutSeconds,
  });
  return transaction;
}

/**
 * Encode a sealed emergency payload for `create_request`.
 *
 * Accepts the `EncryptedEnvelope` produced by `encryptEmergencyPayload` (the
 * normal path) or a raw hex string (for tests / replay). Plaintext is
 * rejected outright: contact numbers and medical notes must never reach a
 * ledger entry, and the contract now refuses an empty payload.
 */
export function encodeEncryptedPayload(payload) {
  if (typeof payload === "string") {
    const hex = payload.trim();
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error(
        "Encrypted payload must be a hex string or an EncryptedEnvelope.",
      );
    }
    return hex;
  }
  if (payload && typeof payload === "object") {
    if (!isEncryptedEnvelope(payload)) {
      throw new Error(
        "Encrypted payload envelope is malformed, truncated or of an unknown version.",
      );
    }
    return Buffer.from(JSON.stringify(payload), "utf8").toString("hex");
  }
  throw new Error(
    "An encrypted payload is required. Emergency contact details are never sent in plaintext.",
  );
}

/**
 * Broadcast a help request.
 *
 * @param encryptedPayload sealed `EncryptedEnvelope` (or hex string). The
 *        contact number, nickname and medical notes must already be inside it
 *        — use `encryptEmergencyPayload` with each responder's public key.
 * @param options.priority client-side display tier only. It is *not* a
 *        contract field and is deliberately not sent on-chain: the deployed
 *        `create_request` takes exactly five arguments, and sending a sixth
 *        used to make every submission revert.
 */
export async function createRequest(
  requester,
  lat,
  lng,
  emergencyType,
  encryptedPayload,
  wallet,
  options = {},
) {
  const signerAddress = await resolveWalletAddress(wallet, requester);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const payloadHex = encodeEncryptedPayload(encryptedPayload);
  const priorityIndex = PRIORITY_LEVELS.indexOf(options.priority);
  const idempotencyKey = typeof options?.idempotencyKey === "string"
    ? options.idempotencyKey
    : "";
  const operation = idempotencyKey ? "create_request_idempotent" : "create_request";
  const op = Operation.invokeContractFunction({
    contract: CONTRACT_ID,
    function: operation,
    args: [
      scv(requester, { type: "address" }),
      scv(encodeCoord(lat, "lat"), { type: "i32" }),
      scv(encodeCoord(lng, "lng"), { type: "i32" }),
      scv(emergencyType, { type: "string" }),
      scv(Buffer.from(payloadHex, "hex"), { type: "bytes" }),
      ...(idempotencyKey ? [scv(idempotencyKey, { type: "string" })] : []),
    ],
  });

  const storageEntries = [{
    key: "create_request",
    bytes: payloadHex.length / 2,
    reads: 1,
    writes: 2,
    ttlLedgers: 120,
    persistent: true,
  }];
  const budget = estimateSorobanStorageBudget(storageEntries);
  const maxFeeBudget = Number(import.meta.env?.VITE_SOROBAN_MAX_FEE_BUDGET || 0);
  if (maxFeeBudget > 0 && budget.transactionFee > maxFeeBudget) {
    throw new SorobanBudgetExceededError(budget.transactionFee, maxFeeBudget);
  }
  const tx = new TransactionBuilder(account, {
    fee: String(Math.max(Number(BASE_FEE), budget.transactionFee)),
    networkPassphrase: NETWORK,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();

  let result;
  try {
    result = await sendWrite(tx, wallet, operation);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/resource|budget|fee|limit/i.test(msg)) {
      throw new Error(`Transaction exceeds Soroban storage/fee budget (estimated fee: ${budget.transactionFee} stroops). ${msg}`);
    }
    throw err;
  }
  const retval = scValToNative(result.returnValue);
  try {
    if (typeof window !== "undefined" && (window as any).__telemetry?.recordEvent) {
      (window as any).__telemetry.recordEvent("soroban.tx_budget", {
        function: "create_request",
        contractId: CONTRACT_ID,
        estimatedFee: budget.transactionFee,
        writeBytes: budget.writeBytes,
        entries: budget.entries,
      });
    }
  } catch {}
  return {
    requestId: safeToNumber(retval),
    hash: result.hash,
    priority: priorityIndex >= 0 ? options.priority : "Medium",
    estimatedFee: budget.transactionFee,
  };
}

export async function acceptRequest(
  responder,
  requestId,
  lat,
  lng,
  etaSeconds,
  wallet,
  idempotencyKey = "",
) {
  const signerAddress = await resolveWalletAddress(wallet, responder);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const budget = estimateSorobanStorageBudget([{ key: "accept_request", bytes: 128, reads: 2, writes: 2, ttlLedgers: 120, persistent: true }]);
  const maxFeeBudget = Number(import.meta.env?.VITE_SOROBAN_MAX_FEE_BUDGET || 0);
  if (maxFeeBudget > 0 && budget.transactionFee > maxFeeBudget) {
    throw new SorobanBudgetExceededError(budget.transactionFee, maxFeeBudget);
  }
  const tx = new TransactionBuilder(account, {
    fee: String(Math.max(Number(BASE_FEE), budget.transactionFee)),
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: CONTRACT_ID,
        function: idempotencyKey ? "accept_request_idempotent" : "accept_request",
        args: [
          scv(responder, { type: "address" }),
          scv(guardNaN(Number(requestId), "requestId"), { type: "u64" }),
          scv(encodeCoord(lat, "lat"), { type: "i32" }),
          scv(encodeCoord(lng, "lng"), { type: "i32" }),
          scv(guardNaN(Number(etaSeconds), "etaSeconds"), { type: "u32" }),
          ...(idempotencyKey ? [scv(idempotencyKey, { type: "string" })] : []),
        ],
      }),
    )
    .setTimeout(30)
    .build();

  let result;
  try {
    result = await sendWrite(
      tx,
      wallet,
      idempotencyKey ? "accept_request_idempotent" : "accept_request",
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/resource|budget|fee|limit/i.test(msg)) {
      throw new Error(`Transaction exceeds Soroban storage/fee budget (estimated fee: ${budget.transactionFee} stroops). ${msg}`);
    }
    throw err;
  }
  const retval = scValToNative(result.returnValue);
  try {
    if (typeof window !== "undefined" && (window as any).__telemetry?.recordEvent) {
      (window as any).__telemetry.recordEvent("soroban.tx_budget", { function: "accept_request", contractId: CONTRACT_ID, estimatedFee: budget.transactionFee, writeBytes: budget.writeBytes, entries: budget.entries });
    }
  } catch {}
  return { index: safeToNumber(retval), hash: result.hash, estimatedFee: budget.transactionFee };
}

export async function markArrived(responder, requestId, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, responder);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "mark_arrived",
    args: [
      scv(responder, { type: "address" }),
      scv(Number(requestId), { type: "u64" }),
    ],
  });

  return await sendWrite(tx, wallet, "mark_arrived");
}

let trackingKeypair = null;
let trackingAccount = null;

async function getTrackingSigner() {
  if (trackingKeypair && trackingAccount)
    return { keypair: trackingKeypair, account: trackingAccount };
  trackingKeypair = Keypair.random();
  const addr = trackingKeypair.publicKey();
  await ensureAccountFunded(addr);
  trackingAccount = await server.getAccount(addr);
  return { keypair: trackingKeypair, account: trackingAccount };
}

export async function updateLocation(responder, requestId, lat, lng) {
  const { keypair, account } = await getTrackingSigner();
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: CONTRACT_ID,
        function: "update_location",
        args: [
          scv(responder, { type: "address" }),
          scv(Number(requestId), { type: "u64" }),
          scv(encodeCoord(lat, "lat"), { type: "i32" }),
          scv(encodeCoord(lng, "lng"), { type: "i32" }),
        ],
      }),
    )
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  const preparedTx = rpc.assembleTransaction(tx, sim, NETWORK).build();
  preparedTx.sign(keypair);
  const response = await server.sendTransaction(preparedTx);

  if (response.status === "ERROR") {
    throw new Error(
      response.errorResult?.result?.code || "Tracking transaction error",
    );
  }

  const hash = response.hash;
  for (let i = 0; i < 20; i++) {
    const txResult = await server.getTransaction(hash);
    if (txResult.status === "SUCCESS") return;
    if (txResult.status === "FAILED") throw new Error("Tracking tx failed");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function resolveRequest(requester, requestId, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, requester);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "resolve_request",
    args: [scv(requester, { type: "address" }), scv(Number(requestId), { type: "u64" })],
  });

  return await sendWrite(tx, wallet, "resolve_request");
}

export async function cancelRequest(requester, requestId, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, requester);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "cancel_request",
    args: [scv(requester, { type: "address" }), scv(Number(requestId), { type: "u64" })],
  });

  return await sendWrite(tx, wallet, "cancel_request");
}

// Enhanced record function with CORS protection and cryptographic material safety
const _recordCache = new Map();
const _RECORD_CACHE_TTL = 60000; // 1 minute cache TTL
const _MAX_CACHE_SIZE = 100; // Prevent memory exhaustion attacks

function _sanitizeCryptographicMaterial(value) {
  // Prevent leakage of sensitive cryptographic materials
  if (!value) return "";

  // Handle non-string inputs safely
  const str = String(value);

  // Validate input length to prevent DoS
  if (str.length > 1000) {
    return "[INVALID_INPUT]";
  }

  // Truncate to prevent exposure of full cryptographic fingerprints
  if (str.length > 64) {
    return str.slice(0, 32) + "..." + str.slice(-8);
  }

  // Remove potential hex prefixes that could leak structure
  return str.replace(/^0x/i, "");
}

function _isCorsSafeError(error) {
  // Identify CORS-related errors that shouldn't expose sensitive data
  const message = error?.message || "";
  const corsPatterns = ["CORS", "cross-origin", "network", "fetch", "timeout"];
  return corsPatterns.some((pattern) =>
    message.toLowerCase().includes(pattern),
  );
}

// ── Admin functions (Aegis Vault) ──────────────────────────────

export async function getAegisAdmin() {
  if (!AEGIS_VAULT_ID) return null;
  const sim = await simulateRead(contract.call("get_admin"));
  if (!sim.result) return null;
  const raw = scValToNative(sim.result.retval);
  return raw || null;
}

export async function getAegisPayoutAmount() {
  if (!AEGIS_VAULT_ID) return null;
  const sim = await simulateRead(contract.call("payout_amount"));
  if (!sim.result) return null;
  return safeToNumber(scValToNative(sim.result.retval));
}

/** The vault's zone differential-privacy policy (#529): the parameters plus
 *  the smallest box side they currently allow. Null when no vault is
 *  configured. While `enabled` is false the vault checks nothing. */
export async function getZonePrivacyPolicy() {
  if (!AEGIS_VAULT_ID) return null;
  const vault = new Contract(
    assertValidContractId(AEGIS_VAULT_ID, "VITE_AEGIS_VAULT_ID"),
  );
  return _withCache("getZonePrivacyPolicy", [AEGIS_VAULT_ID], CACHE_TTL.long, async () => {
    const [params, min] = await Promise.all([
      simulateRead(vault.call("privacy_params")),
      simulateRead(vault.call("min_box_dimension")),
    ]);
    if (!params.result) return null;
    const raw = scValToNative(params.result.retval);
    return {
      enabled: !!raw.enabled,
      epsilonMilli: safeToNumber(raw.epsilon_milli),
      sensitivity: safeToNumber(raw.sensitivity),
      tailMult: safeToNumber(raw.tail_mult),
      grid: safeToNumber(raw.grid),
      kCells: safeToNumber(raw.k_cells),
      minBoxDimension: min.result ? safeToNumber(scValToNative(min.result.retval)) : 0,
    };
  });
}

export async function setAegisPayoutAmount(admin, amount, wallet) {
  if (!AEGIS_VAULT_ID) throw new Error("VITE_AEGIS_VAULT_ID not configured");
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "set_payout_amount",
        args: [
          scv(signerAddress, { type: "address" }),
          scv(BigInt(amount), { type: "i128" }),
        ],
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, "set_payout_amount");
}

export async function setAegisPrivacyParams(params, wallet) {
  if (!AEGIS_VAULT_ID) throw new Error("VITE_AEGIS_VAULT_ID not configured");
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "set_privacy_params",
        args: [
          scv(signerAddress, { type: "address" }),
          nativeToScVal({
            enabled: !!params.enabled,
            epsilon_milli: Number(params.epsilonMilli),
            sensitivity: Number(params.sensitivity),
            tail_mult: Number(params.tailMult),
            grid: Number(params.grid),
            k_cells: Number(params.kCells),
          }),
        ],
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, "set_privacy_params");
}

/** Upgrade the configured Aegis vault to the supplied 32-byte WASM hash. */
export async function upgradeAegisVault(wasmHash, wallet) {
  if (!AEGIS_VAULT_ID) throw new Error("VITE_AEGIS_VAULT_ID not configured");
  const normalizedHash = String(wasmHash || "").replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(normalizedHash)) {
    throw new Error("WASM hash must be exactly 32 bytes of hexadecimal");
  }

  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: assertValidContractId(AEGIS_VAULT_ID, "VITE_AEGIS_VAULT_ID"),
        function: "upgrade",
        args: [scv(Buffer.from(normalizedHash, "hex"), { type: "bytes" })],
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, "upgrade");
}

export async function validateAegisZone(publicInputsPrefix) {
  if (!AEGIS_VAULT_ID)
    throw new Error("VITE_AEGIS_VAULT_ID not configured — deploy aegis_vault first");
  const vault = new Contract(AEGIS_VAULT_ID);
  const sim = await simulateRead(vault.call(
    "validate_zone",
    nativeToScVal(publicInputsPrefix instanceof Uint8Array
      ? publicInputsPrefix
      : new Uint8Array(publicInputsPrefix)),
  ));
  if (sim.error) {
    throw new Error(typeof sim.error === "string" ? sim.error : "Zone validation failed");
  }
  return true;
}

// ── Multi-asset treasury (Aegis Vault, #541) ───────────────────
function aegisCall(fn, ...args) {
  return new Contract(AEGIS_VAULT_ID).call(fn, ...args);
}

async function readNative(call, fallback) {
  const sim = await simulateRead(call);
  if (!sim?.result) return fallback;
  return scValToNative(sim.result.retval);
}

/** Per-asset reserve, daily cap usage and target weight for every treasury asset. */
export async function getTreasurySnapshot() {
  if (!AEGIS_VAULT_ID) return [];
  const assets = (await readNative(aegisCall("treasury_assets"), [])) || [];
  return Promise.all(
    assets.map(async (asset) => {
      const arg = scv(asset, { type: "address" });
      const [reserve, limit, spent, remaining, weight] = await Promise.all([
        readNative(aegisCall("treasury_reserve", arg), 0n),
        readNative(aegisCall("daily_limit", arg), 0n),
        readNative(aegisCall("spent_today", arg), 0n),
        readNative(aegisCall("remaining_today", arg), 0n),
        readNative(aegisCall("target_weight", arg), 0),
      ]);
      return toAssetRow(asset, { reserve, limit, spent, remaining, weight });
    }),
  );
}

/** Signed buy(+)/sell(-) amounts per treasury asset to reach target weights.
 *  `prices` follows the order of `treasury_assets`. */
export async function getTreasuryRebalancePlan(prices) {
  if (!AEGIS_VAULT_ID) return [];
  const arg = nativeToScVal(
    prices.map((p) => BigInt(p)),
    { type: "i128" },
  );
  const plan = await readNative(aegisCall("rebalance_plan", arg), []);
  return (plan || []).map(toAmount);
}

export async function setTreasuryDailyLimit(asset, limit, wallet) {
  if (!AEGIS_VAULT_ID) throw new Error("VITE_AEGIS_VAULT_ID not configured");
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "set_daily_limit",
        args: [
          scv(signerAddress, { type: "address" }),
          scv(asset, { type: "address" }),
          scv(BigInt(limit), { type: "i128" }),
        ],
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, "set_daily_limit");
}

// ── Price oracle conversions (HelPhone DAO, #543) ──────────────
const DAO_ORACLE_CONTRACT_ID = import.meta.env?.VITE_HELPHONE_DAO_ID || "";

/** Live token conversion via the DAO's oracle adapter (e.g. XLM -> USDC).
 *  Throws an Error with a user-facing message; a feed older than 1 hour
 *  surfaces as the "stale" message. */
export async function getOracleQuote(fromToken, toToken, amount) {
  if (!DAO_ORACLE_CONTRACT_ID) throw new Error("VITE_HELPHONE_DAO_ID not configured");
  const call = new Contract(DAO_ORACLE_CONTRACT_ID).call(
    "quote_conversion",
    scv(fromToken, { type: "address" }),
    scv(toToken, { type: "address" }),
    scv(BigInt(amount), { type: "i128" }),
  );
  let sim;
  try {
    sim = await simulateRead(call);
  } catch (err) {
    throw new Error(ORACLE_ERROR_MESSAGES[classifyOracleError(err)]);
  }
  if (sim?.error) {
    throw new Error(ORACLE_ERROR_MESSAGES[classifyOracleError(sim.error)]);
  }
  if (!sim?.result) throw new Error(ORACLE_ERROR_MESSAGES.unknown);
  return {
    fromToken,
    toToken,
    amountIn: Number(amount),
    amountOut: toAmount(scValToNative(sim.result.retval)),
  };
}

export async function withdrawProtocolFees(
  tokenAddress,
  recipient,
  amount,
  wallet,
) {
  if (!AEGIS_VAULT_ID) throw new Error("VITE_AEGIS_VAULT_ID not configured");
  const signerAddress = await resolveWalletAddress(wallet);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: AEGIS_VAULT_ID,
        function: "fund_zone",
        args: [
          scv(signerAddress, { type: "address" }),
          nativeToScVal(new Uint8Array(160)),
          scv(BigInt(amount), { type: "i128" }),
        ],
      }),
    )
    .setTimeout(30)
    .build();
  return await sendWrite(tx, wallet, "withdraw_protocol_fees");
}

export async function recordExpertVerification(
  walletAddress,
  action,
  txHash,
  proofFingerprint,
  wallet,
  idempotencyKey = "",
) {
  if (!walletAddress) throw new Error("Wallet address is not available yet");

  // Sanitize sensitive cryptographic material before processing
  const sanitizedFingerprint = _sanitizeCryptographicMaterial(proofFingerprint);

  // Check cache to prevent duplicate CORS requests with same data
  const cacheKey = `${walletAddress}-${action}-${sanitizedFingerprint}`;
  const cached = _recordCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < _RECORD_CACHE_TTL) {
    return cached.result;
  }

  try {
    const signerAddress = await resolveWalletAddress(wallet, walletAddress);
    if (!signerAddress) throw new Error("Wallet address is not available yet");
    await ensureAccountFunded(signerAddress);
    const account = await server.getAccount(signerAddress);

    // Build transaction with sanitized data
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: CONTRACT_ID,
          function: idempotencyKey ? "record_expert_verification_once" : "record_expert_verification",
          args: [
            scv(signerAddress, { type: "address" }),
            scv(action, { type: "string" }),
            scv(txHash || "", { type: "string" }),
            scv(proofFingerprint || "", { type: "string" }), // Use original for transaction
            ...(idempotencyKey ? [scv(idempotencyKey, { type: "string" })] : []),
          ],
        }),
      )
      .setTimeout(30)
      .build();

    // Add timeout protection for CORS requests
    const recordPromise = sendWrite(
      tx,
      wallet,
      idempotencyKey ? "record_expert_verification_once" : "record_expert_verification",
    );
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Request timeout")), 20000),
    );

    const result = await Promise.race([recordPromise, timeoutPromise]);

    // Cache successful result
    _recordCache.set(cacheKey, { timestamp: Date.now(), result });

    // Clean up old cache entries to prevent memory exhaustion
    if (_recordCache.size > _MAX_CACHE_SIZE) {
      const now = Date.now();
      const keysToDelete = [];
      for (const [key, value] of _recordCache.entries()) {
        if (now - value.timestamp > _RECORD_CACHE_TTL) {
          keysToDelete.push(key);
        }
      }
      // Delete in batch to prevent timing attacks
      keysToDelete.forEach((key) => _recordCache.delete(key));
    }

    return result;
  } catch (err) {
    // CORS-safe error handling - don't expose cryptographic materials in errors
    if (_isCorsSafeError(err)) {
      throw new Error("Network error - unable to record verification");
    }
    // For other errors, sanitize message to prevent data leakage
    const sanitizedMessage = err.message
      .replace(/0x[a-fA-F0-9]{32,}/g, "[REDACTED]")
      .replace(/[a-zA-Z0-9]{64,}/g, "[REDACTED]");
    throw new Error(sanitizedMessage || "Recording failed");
  }
}

// ── Two-Step Ownership Transfer (helphone-contract) ────────────────────────
//
// Mirrors the propose_transfer / accept_transfer / revoke_transfer functions
// added to contract/contracts/helphone-contract/src/lib.rs.
//
// The three functions follow the same sendWrite pattern used by all write
// operations in this file: fund account → build tx → simulate → sign → submit.

/** Read the pending new owner from the contract (or null if none). */
export async function getPendingOwner() {
  const sim = await simulateRead(contract.call("get_pending_owner"));
  if (!sim.result) return null;
  const raw = scValToNative(sim.result.retval);
  return raw || null;
}

/**
 * Step 1 — Propose transferring ownership to `newOwner`.
 * Only the current admin may call this. Replaces any earlier pending transfer.
 *
 * @param currentOwner - Stellar address of the current contract admin
 * @param newOwner     - Stellar address of the intended new owner
 * @param wallet       - Signed wallet (StellarWalletsKit instance or compatible)
 */
export async function proposeTransfer(currentOwner, newOwner, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, currentOwner);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "propose_transfer",
    args: [scv(signerAddress, { type: "address" }), scv(newOwner, { type: "address" })],
  });
  return await sendWrite(tx, wallet, "propose_transfer");
}

/**
 * Step 2 — Accept the pending ownership transfer.
 * Only the address nominated via proposeTransfer may call this.
 * On success the caller becomes the new admin.
 *
 * @param newOwner - Stellar address of the incoming new owner
 * @param wallet   - Signed wallet for newOwner
 */
export async function acceptTransfer(newOwner, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, newOwner);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "accept_transfer",
    args: [scv(signerAddress, { type: "address" })],
  });
  return await sendWrite(tx, wallet, "accept_transfer");
}

/**
 * Revoke a pending ownership transfer.
 * Callable by either the current admin (cancels their proposal) or the
 * nominated new owner (declines the handoff).
 *
 * @param callerAddress - Stellar address of the caller (admin or pending owner)
 * @param wallet        - Signed wallet for callerAddress
 */
export async function revokeTransfer(callerAddress, wallet) {
  const signerAddress = await resolveWalletAddress(wallet, callerAddress);
  if (!signerAddress) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signerAddress);
  const account = await server.getAccount(signerAddress);
  const tx = await buildInvocation({
    account,
    functionName: "revoke_transfer",
    args: [scv(signerAddress, { type: "address" })],
  });
  return await sendWrite(tx, wallet, "revoke_transfer");
}

// ── Replay-protection nonce tracking (client-side mirror of contract/nonce.rs) ──
//
// Tracks the next expected on-chain nonce per account locally so callers can
// attach it to state-changing invocations without an extra read round-trip.
// The contract is still the source of truth: a stale local value is only a
// perf miss, never a correctness issue, since the contract itself rejects a
// reused/out-of-order nonce (#560).
const _localNonceCache = new Map();

export function getLocalNonce(accountAddress) {
  return _localNonceCache.get(accountAddress) ?? 0;
}

export function advanceLocalNonce(accountAddress) {
  const next = getLocalNonce(accountAddress) + 1;
  _localNonceCache.set(accountAddress, next);
  return next;
}

export function resetLocalNonce(accountAddress, value = 0) {
  _localNonceCache.set(accountAddress, value);
}

// ── M-of-N multisig proposals (#575) ─────────────────────────────────────
/** Combine independently collected signatures for one transaction envelope. */
export function aggregateProposalSignatures(proposal, signatures, threshold) {
  if (!proposal?.transactionXdr || !proposal?.networkPassphrase) {
    throw new Error("Proposal transaction envelope is required");
  }
  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new Error("Threshold must be a positive integer");
  }
  const unique = new Map();
  for (const entry of signatures || []) {
    if (!entry?.signer || !entry?.signedTransactionXdr) continue;
    unique.set(entry.signer, entry);
  }
  const collected = [...unique.values()];
  return {
    ...proposal,
    signatures: collected,
    approvalCount: collected.length,
    threshold,
    ready: collected.length >= threshold,
  };
}

async function sendMultisigCall(signerAddress, functionName, args, wallet) {
  const signer = await resolveWalletAddress(wallet, signerAddress);
  if (!signer) throw new Error("Wallet address is not available yet");
  await ensureAccountFunded(signer);
  const account = await server.getAccount(signer);
  const tx = await buildInvocation({
    account,
    functionName,
    args,
  });
  return sendWrite(tx, wallet, functionName);
}

export async function createAdminProposal(proposer, newAdmin, wallet) {
  return sendMultisigCall(proposer, "create_admin_proposal", [
    scv(proposer, { type: "address" }),
    scv(newAdmin, { type: "address" }),
  ], wallet);
}

export async function approveAdminProposal(id, signer, wallet) {
  return sendMultisigCall(signer, "approve_admin_proposal", [
    scv(BigInt(id), { type: "u64" }),
    scv(signer, { type: "address" }),
  ], wallet);
}

export async function executeAdminProposal(id, signer, wallet) {
  return sendMultisigCall(signer, "execute_admin_proposal", [
    scv(BigInt(id), { type: "u64" }),
  ], wallet);
}

export async function getAdminProposal(id) {
  const sim = await simulateRead(contract.call("get_admin_proposal", scv(BigInt(id), { type: "u64" })));
  return sim.result ? scValToNative(sim.result.retval) : null;
}

async function sendDaoCall(signerAddress, functionName, args, wallet) {
  const signer = await resolveWalletAddress(wallet, signerAddress);
  if (!signer) throw new Error("Wallet address is not available yet");
  const contractId = getDaoContractId();
  await ensureAccountFunded(signer);
  const account = await server.getAccount(signer);
  const tx = await buildInvocation({ account, functionName, args, contractId });
  return sendWrite(tx, wallet, functionName);
}

async function simulateDaoRead(functionName, args) {
  const dao = new Contract(getDaoContractId());
  const sim = await simulateRead(dao.call(functionName, ...args));
  return sim.result ? scValToNative(sim.result.retval) : null;
}

export async function getDaoProposal(id) {
  const proposalId = BigInt(id);
  const [proposal, timelock, cancellationApprovals, securityMultisig] = await Promise.all([
    simulateDaoRead("get_proposal", [scv(proposalId, { type: "u64" })]),
    simulateDaoRead("get_timelock", [scv(proposalId, { type: "u64" })]),
    simulateDaoRead("get_cancellation_approval_count", [scv(proposalId, { type: "u64" })]),
    simulateDaoRead("get_security_multisig", []),
  ]);
  return proposal ? {
    ...proposal,
    timelock,
    cancellationApprovals: Number(cancellationApprovals || 0),
    cancellationThreshold: Number(Array.isArray(securityMultisig) ? securityMultisig[1] : 1),
  } : null;
}

export function queueDaoProposal(id, signer, wallet) {
  return sendDaoCall(signer, "queue_proposal", [scv(BigInt(id), { type: "u64" })], wallet);
}

export function executeDaoProposal(id, signer, wallet) {
  return sendDaoCall(signer, "execute_proposal", [scv(BigInt(id), { type: "u64" })], wallet);
}

export function approveDaoCancellation(id, guardian, wallet) {
  return sendDaoCall(guardian, "approve_cancellation", [
    scv(guardian, { type: "address" }), scv(BigInt(id), { type: "u64" }),
  ], wallet);
}

export function cancelQueuedDaoProposal(id, signer, wallet) {
  return sendDaoCall(signer, "cancel_queued_proposal", [scv(BigInt(id), { type: "u64" })], wallet);
}

export function configureDaoSecurityMultisig(admin, guardianAddresses, threshold, wallet) {
  return sendDaoCall(admin, "set_security_multisig", [
    scv(admin, { type: "address" }),
    scv(guardianAddresses, { type: "vec", elementType: "address" }),
    scv(Number(threshold), { type: "u32" }),
  ], wallet);
}

/**
 * Execute the ISP-021 grant cascade for a DAO proposal.
 * Success is reported only after chain confirmation; indexed history then
 * advances the TreasuryPanel state machine.
 */
export async function executeGrantCascade(proposalId, options = {}) {
  const {
    wallet,
    signer,
    incidentId,
    asset,
    recipient,
    amount,
    publicInputs = new Uint8Array(),
    proofBytes = new Uint8Array(),
  } = options;
  requireCascadeContractIds();
  return runGrantCascade(proposalId, {
    wallet,
    signer,
    incidentId,
    asset,
    recipient,
    amount,
    publicInputs,
    proofBytes,
  }, {
    sendDaoCall,
    encodeArgs: (params) => [
      scv(params.signer, { type: "address" }),
      scv(BigInt(params.proposalId), { type: "u64" }),
      scv(Number(params.incidentId), { type: "u32" }),
      scv(params.asset, { type: "address" }),
      scv(params.recipient, { type: "address" }),
      scv(BigInt(params.amount), { type: "i128" }),
      scv(params.publicInputs, { type: "bytes" }),
      scv(params.proofBytes, { type: "bytes" }),
    ],
    confirmIndexed: async (id) => {
      try {
        const base = import.meta.env?.VITE_SERVER_URL || "";
        const res = await fetch(`${base}/api/history/cascade/${id}`, { cache: "no-store" });
        if (!res.ok) return "executing";
        const body = await res.json();
        return body.status || "executing";
      } catch {
        return "executing";
      }
    },
  });
}
