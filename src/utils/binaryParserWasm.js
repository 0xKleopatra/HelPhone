/**
 * JS wrapper for the WASM render-path reader (spike, ADR-014)
 * and JS ↔ Rust/WASM telemetry parsing bridge (ISP-032).
 *
 * Decoder identity / schema version are part of every report:
 *   { decoder, schemaVersion, wasmHash }
 * A schema-version mismatch throws SchemaVersionError (never falls back to a
 * silently different decoder). A WASM trap falls back to JS but emits the
 * distinct WasmTrapFallback error class with decoder/version tags.
 */

import { recordParserAlloc } from "../lib/heapForensics.ts";
import {
  FRAME_BYTES,
  FRAME_VERSION,
  KIND_NAME,
  PRIORITY_NAME,
  SCHEMA_VERSION,
  BinaryParseError,
  SchemaVersionError,
  WasmTrapFallback,
  parseFrame as jsParseFrame,
  parseBatch as jsParseBatch,
  priorityFor,
} from './binaryParser.js';
import {
  WasmViewCache,
  WASM_PAGE_SIZE,
  wasmMemoryBudgetBytes,
  createMemoryPageTrace,
  traceMemoryOp,
  snapshotMemoryTrace,
} from '../lib/wasmMemory.ts';
import { loadVerifiedWasm, WasmIntegrityError, sha256Hex } from './wasmLoader.js';
import {
  recordSchemaVersionFailure,
  recordTrapFallback,
  recordDecoderIdentity,
} from './telemetryDiagnostics.js';

const PAGE = WASM_PAGE_SIZE;
const FUNCTIONS = { flatbuffers: "fb_positions", capnp: "capnp_positions" };

export { SchemaVersionError, WasmTrapFallback };

const STATUS_TO_CODE = {
  [-1]: 'truncated',
  [-2]: 'bad_magic',
  [-3]: 'bad_version',
  [-4]: 'bad_kind',
  [-5]: 'bad_priority',
  [-6]: 'non_finite',
  [-7]: 'bad_coordinates',
};

function toBytes(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('telemetry parser expects an ArrayBuffer or ArrayBufferView');
}

async function instantiate(source) {
  if (source instanceof WebAssembly.Module) return WebAssembly.instantiate(source, {});
  if (typeof Response !== "undefined" && (source instanceof Response || source instanceof Promise)) {
    const res = await source;
    if (WebAssembly.instantiateStreaming && res.headers?.get("content-type") === "application/wasm") {
      return (await WebAssembly.instantiateStreaming(res, {})).instance;
    }
    return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance;
  }
  return (await WebAssembly.instantiate(source, {})).instance;
}

/** Best-effort read of the offending version from frame/FlatBuffers/Cap'n Proto bytes. */
function readWireSchemaVersion(format, bytes) {
  try {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (format === 'frame') return bytes.byteLength > 4 ? bytes[4] : null;
    if (format === 'flatbuffers') {
      if (bytes.byteLength < 8) return null;
      const root = v.getUint32(0, true);
      if (!root || root + 4 > bytes.byteLength) return null;
      const vt = root - v.getInt32(root, true);
      if (vt < 0 || vt + 4 > bytes.byteLength) return null;
      const vtSize = v.getUint16(vt, true);
      if (vtSize <= 10) return null;
      const off = v.getUint16(vt + 10, true);
      if (!off || root + off + 4 > bytes.byteLength) return null;
      return v.getUint32(root + off, true);
    }
    if (format === 'capnp') {
      if (bytes.byteLength < 16) return null;
      const segCount = v.getUint32(0, true) + 1;
      if (segCount > 64) return null;
      // Decode the root struct pointer in segment 0 (near pointers cover the
      // schema-mismatch corpus; far-pointer messages also work via the Rust
      // `last_schema_version` export).
      let rootPtr = (4 + 4 * segCount + 7) & ~7;
      const seg0Size = v.getUint32(4, true) * 8;
      const lo = v.getUint32(rootPtr, true);
      const hi = v.getUint32(rootPtr + 4, true);
      if ((lo & 3) === 0) {
        const pos = rootPtr + 8 + (v.getInt32(rootPtr, true) >> 2) * 8;
        const dataBytes = (hi & 0xffff) * 8;
        if (pos + 4 <= bytes.byteLength && dataBytes >= 8) return v.getUint32(pos + 4, true);
      } else if ((lo & 3) === 2 && (lo & 4) === 0) {
        const pad = (4 + 4 * segCount + 7) & ~7;
        const segStarts = [pad];
        let at = pad;
        for (let i = 0; i < segCount; i++) {
          segStarts[i] = at;
          at += v.getUint32(4 + 4 * i, true) * 8;
        }
        const padPos = segStarts[hi >>> 0];
        if (padPos != null && padPos + 4 <= bytes.byteLength) {
          const plo = v.getUint32(padPos, true);
          if ((plo & 3) === 0) {
            const pos = padPos + 8 + (v.getInt32(padPos, true) >> 2) * 8;
            const dataBytes = (v.getUint32(padPos + 4, true) & 0xffff) * 8;
            if (pos + 4 <= bytes.byteLength && dataBytes >= 8) return v.getUint32(pos + 4, true);
          }
        }
      }
      void seg0Size;
    }
  } catch {
    // Corrupt message: leave got null; the typed error still reports mismatch.
  }
  return null;
}

function decoderError(code, message, { decoder = 'wasm', wasmHash = null, schemaVersion = SCHEMA_VERSION, status, format } = {}) {
  const error = new BinaryParseError(code, message);
  error.decoder = decoder;
  error.wasmHash = wasmHash ?? null;
  error.schemaVersion = schemaVersion;
  if (status !== undefined) error.status = status;
  if (format) error.format = format;
  error.details = { decoder: error.decoder, schemaVersion: error.schemaVersion, wasmHash: error.wasmHash, status };
  return error;
}

function schemaVersionError(got, { decoder = 'wasm', wasmHash = null, format } = {}) {
  return new SchemaVersionError({
    expected: SCHEMA_VERSION,
    got: got ?? null,
    decoder,
    wasmHash,
    format,
    code: 'bad_version',
  });
}

export async function createWasmPositionReader(source, options = {}) {
  const {
    initialCapacity = 1024,
    initialInputBytes = 256 * 1024,
    maxMemoryBytes,
    maxMemoryMb,
    wasmHash: suppliedHash,
  } = options;
  let rawBytes = null;
  if (source instanceof ArrayBuffer) rawBytes = new Uint8Array(source);
  else if (ArrayBuffer.isView(source)) rawBytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  const wasmHash = suppliedHash ?? (rawBytes ? await sha256Hex(rawBytes) : null);

  // Labelled so traces attribute cold-start instantiate to wasm.init (#795).
  const t0 = performance.now();
  const instance = await instantiate(source);
  try {
    performance.measure("wasm.init", { start: t0, end: performance.now() });
  } catch {
    /* measure unsupported */
  }
  const ex = instance.exports;
  const exportedSchemaVersion = typeof ex.schema_version === 'function' ? ex.schema_version() >>> 0 : null;
  if (exportedSchemaVersion !== SCHEMA_VERSION) {
    const error = schemaVersionError(exportedSchemaVersion, { decoder: 'wasm', wasmHash, format: 'wasm_handshake' });
    recordSchemaVersionFailure(error);
    throw error;
  }
  if (!(ex.memory instanceof WebAssembly.Memory)) {
    throw new WasmIntegrityError('telemetry_reader.wasm is missing required exports');
  }
  // Count linear-memory growth: WASM memory is invisible to heap snapshots (#793).
  const limitBytes = maxMemoryBytes ?? wasmMemoryBudgetBytes(maxMemoryMb);
  const memory = ex.memory;
  const memoryTrace = createMemoryPageTrace(memory, { label: 'telemetry_reader', limitBytes });
  const heapBase = ex.__heap_base ? ((ex.__heap_base.value + 7) & ~7) : 1024 * 64;

  let outCap = 0;
  let outPtr = heapBase;
  let inPtr = 0;
  let inCap = 0;
  let bytesView = null;
  const positions = { count: 0, capacity: 0, id: null, kind: null, status: null, latE6: null, lngE6: null, headingCdeg: null };

  function growPages(delta, op = 'grow') {
    try {
      memory.grow(delta);
    } catch (error) {
      throw decoderError('wasm_memory_budget', `WASM memory budget exceeded (${String(error?.message || error)})`, {
        decoder: 'wasm', wasmHash, format: op,
      });
    }
    traceMemoryOp(memoryTrace, memory, op, { requestedBytes: delta * PAGE });
  }

  function layout(cap, inputBytes) {
    outCap = (cap + 3) & ~3;
    inCap = inputBytes;
    inPtr = (outPtr + outCap * 16 + 7) & ~7;
    const need = inPtr + inCap;
    if (need > memory.buffer.byteLength) {
      const delta = Math.ceil((need - memory.buffer.byteLength) / PAGE);
      growPages(delta, 'layout');
    } else {
      traceMemoryOp(memoryTrace, memory, 'layout', { requestedBytes: need });
    }
    remap();
  }

  function remap() {
    const buf = memory.buffer;
    bytesView = new Uint8Array(buf);
    positions.capacity = outCap;
    positions.id = new Uint32Array(buf, outPtr, outCap);
    positions.latE6 = new Int32Array(buf, outPtr + 4 * outCap, outCap);
    positions.lngE6 = new Int32Array(buf, outPtr + 8 * outCap, outCap);
    positions.headingCdeg = new Uint16Array(buf, outPtr + 12 * outCap, outCap);
    positions.kind = new Uint8Array(buf, outPtr + 14 * outCap, outCap);
    positions.status = new Uint8Array(buf, outPtr + 15 * outCap, outCap);
  }

  layout(initialCapacity, initialInputBytes);

  function readPositions(format, input) {
    const fn = ex[FUNCTIONS[format]];
    if (!fn) throw new Error(`WASM reader supports ${Object.keys(FUNCTIONS).join(", ")}, not "${format}"`);
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength);
    // Every frame is copied into linear memory; account the copy (#793, #795).
    recordParserAlloc(bytes.length);
    if (bytes.length > inCap) layout(outCap, Math.max(bytes.length, inCap * 2));
    if (bytesView.buffer !== memory.buffer) remap();
    bytesView.set(bytes, inPtr);
    traceMemoryOp(memoryTrace, memory, 'copy', { format, requestedBytes: bytes.length });
    let n = fn(inPtr, bytes.length, outPtr, outCap);
    if (n === -2) {
      layout(Math.max(ex.needed(), outCap * 2), inCap);
      bytesView.set(bytes, inPtr); // layout() moved the input region
      n = fn(inPtr, bytes.length, outPtr, outCap);
    }
    if (n < 0) {
      traceMemoryOp(memoryTrace, memory, 'rejected', { format, status: n });
      if (n === -3) {
        const got = typeof ex.last_schema_version === 'function'
          ? (ex.last_schema_version() >>> 0)
          : readWireSchemaVersion(format, bytes);
        const error = schemaVersionError(got, { decoder: 'wasm', wasmHash, format });
        recordSchemaVersionFailure(error);
        throw error;
      }
      const code = STATUS_TO_CODE[n] || 'parse_error';
      throw decoderError(code, `WASM ${format} reader rejected the frame (code ${n})`, {
        decoder: 'wasm', wasmHash, status: n, format,
      });
    }
    positions.count = n;
    return n;
  }

  const identity = Object.freeze({ decoder: 'wasm', schemaVersion: SCHEMA_VERSION, wasmHash });
  recordDecoderIdentity(identity);
  return {
    readPositions,
    positions,
    memory,
    identity,
    schemaVersion: SCHEMA_VERSION,
    wasmHash,
    getIdentity: () => identity,
    getMemoryTrace: () => snapshotMemoryTrace(memoryTrace, memory),
    memoryTrace: () => snapshotMemoryTrace(memoryTrace, memory),
  };
}

// ===========================================================================
// ISP-032 TelemetryWasmParser
// ===========================================================================

const DEFAULT_WASM_URL = new URL('../wasm/telemetry_reader.wasm', import.meta.url);
const DEFAULT_SHA_URL = new URL('../wasm/telemetry_reader.wasm.sha256', import.meta.url);

async function resolveSha({ shaUrl, expectedSha256, fetchImpl }) {
  if (expectedSha256) return String(expectedSha256).trim().toLowerCase();
  if (!shaUrl) return undefined;
  const response = await fetchImpl(shaUrl, { cache: 'no-store' });
  if (!response.ok) return undefined;
  const text = (await response.text()).trim().split(/\s+/)[0];
  return /^[0-9a-f]{64}$/i.test(text) ? text.toLowerCase() : undefined;
}

function versionedWasmUrl(url, sha) {
  if (!url) return url;
  try {
    const u = new URL(String(url), typeof location !== 'undefined' ? location.href : 'http://localhost/');
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
    if (sha) u.searchParams.set('v', sha);
    // Tie the fetch URL to the wire schema version as well as the content
    // hash; a stale service-worker cache entry can never alias this key.
    u.searchParams.set('sv', String(SCHEMA_VERSION));
    return u.href;
  } catch {
    return url;
  }
}

export class TelemetryWasmParser {
  constructor(options = {}) {
    this.options = options;
    this.mode = 'js';
    this.decoder = 'js';
    this.schemaVersion = SCHEMA_VERSION;
    this.wasmHash = options.expectedSha256 ? String(options.expectedSha256).trim().toLowerCase() : null;
    this.lastError = null;
    this.lastFallbackError = null;
    this.fatalError = null;
    this.viewCache = new WasmViewCache();
    this.framePool = [];
    this.reusedBatch = [];
    this.ready = false;
    this.initPromise = null;
    this.memoryTrace = null;
    this.stats = {
      parsed: 0,
      wasmParsed: 0,
      fallbackParsed: 0,
      wasmTrapFallbacks: 0,
      schemaVersionErrors: 0,
      errors: 0,
      wasmBatchCalls: 0,
      allocationCount: 0,
      recycledCount: 0,
      objectsCreated: 0,
      viewRefreshes: 0,
    };
  }

  /** Start loading the module without blocking the caller. */
  init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.load().catch((error) => {
      this.lastError = error;
      this.mode = 'js';
      this.decoder = 'js';
      if (error instanceof SchemaVersionError || error instanceof WasmIntegrityError) {
        this.fatalError = error;
      }
      return false;
    });
    return this.initPromise;
  }

  async load() {
    const {
      wasmUrl = DEFAULT_WASM_URL,
      shaUrl = DEFAULT_SHA_URL,
      wasmBytes,
      expectedSha256,
      fetchImpl = globalThis.fetch,
      timeoutMs = 2_000,
      preferWasm = true,
    } = this.options;

    if (!preferWasm || typeof WebAssembly === 'undefined') return false;

    let sha;
    try {
      sha = await resolveSha({ shaUrl, expectedSha256, fetchImpl });
    } catch {
      sha = undefined;
    }

    const loaded = await loadVerifiedWasm({
      url: wasmBytes ? undefined : versionedWasmUrl(wasmUrl, sha),
      bytes: wasmBytes,
      expectedSha256: sha,
      fetchImpl,
      timeoutMs,
      imports: {},
    });

    this.wasmHash = loaded.sha256 || sha || (loaded.bytes ? await sha256Hex(loaded.bytes) : null);
    const exports = loaded.exports;
    if (
      typeof exports.parse_batch !== 'function' ||
      typeof exports.input_ptr !== 'function' ||
      typeof exports.input_cap !== 'function' ||
      typeof exports.output_ptr !== 'function' ||
      !(exports.memory instanceof WebAssembly.Memory)
    ) {
      throw new WasmIntegrityError('telemetry_reader.wasm is missing required exports');
    }

    // Version handshake: a stale WASM module that predates schemaVersion is
    // refused instead of mis-decoding new payloads.
    const exportedSchemaVersion = typeof exports.schema_version === 'function' ? exports.schema_version() >>> 0 : null;
    if (exportedSchemaVersion !== SCHEMA_VERSION) {
      const error = schemaVersionError(exportedSchemaVersion, {
        decoder: 'wasm',
        wasmHash: this.wasmHash,
        format: 'wasm_handshake',
      });
      recordSchemaVersionFailure(error);
      throw error;
    }

    this.exports = exports;
    this.memory = exports.memory;
    this.memoryTrace = createMemoryPageTrace(this.memory, {
      label: 'telemetry_reader.parser',
      limitBytes: wasmMemoryBudgetBytes(),
    });
    this.inputPtr = exports.input_ptr() >>> 0;
    this.outputPtr = exports.output_ptr() >>> 0;
    this.inputCap = exports.input_cap() >>> 0;
    this.outputCap = typeof exports.output_cap === 'function'
      ? exports.output_cap() >>> 0
      : Math.floor(this.inputCap / FRAME_BYTES);
    this.mode = 'wasm';
    this.decoder = 'wasm';
    this.schemaVersion = exportedSchemaVersion;
    this.ready = true;
    this.lastError = null;
    this.fatalError = null;
    recordDecoderIdentity({ decoder: 'wasm', schemaVersion: exportedSchemaVersion, wasmHash: this.wasmHash });
    return true;
  }

  getIdentity() {
    return {
      decoder: this.ready ? 'wasm' : 'js',
      schemaVersion: this.schemaVersion,
      wasmHash: this.wasmHash ?? null,
    };
  }

  consumeFallbackError() {
    const error = this.lastFallbackError;
    this.lastFallbackError = null;
    return error;
  }

  getMemoryTrace() {
    return this.memoryTrace && this.memory ? snapshotMemoryTrace(this.memoryTrace, this.memory) : null;
  }

  #assertUsable() {
    if (this.fatalError) throw this.fatalError;
  }

  #noteFallback(cause, format) {
    const fallback = new WasmTrapFallback({
      cause,
      decoder: 'js',
      schemaVersion: SCHEMA_VERSION,
      wasmHash: this.wasmHash,
      format,
    });
    this.lastFallbackError = fallback;
    this.lastError = fallback;
    this.stats.wasmTrapFallbacks++;
    this.stats.errors++;
    recordTrapFallback(fallback, { format });
    recordDecoderIdentity(this.getIdentity());
    this.ready = false;
    this.mode = 'js';
    this.decoder = 'js';
    traceMemoryOp(this.memoryTrace, this.memory, 'trap', { format, status: -1 });
    return fallback;
  }

  #schemaError(format, bytes) {
    let got = null;
    if (this.exports && typeof this.exports.last_schema_version === 'function') {
      got = this.exports.last_schema_version() >>> 0;
    } else {
      got = readWireSchemaVersion(format, bytes);
    }
    this.stats.schemaVersionErrors++;
    this.stats.errors++;
    const error = schemaVersionError(got, { decoder: 'wasm', wasmHash: this.wasmHash, format });
    recordSchemaVersionFailure(error);
    return error;
  }

  #statusError(status, format, bytes) {
    if (status === -3) return this.#schemaError(format, bytes);
    this.stats.errors++;
    return decoderError(STATUS_TO_CODE[status] || 'parse_error', `wasm ${format} failed (status ${status})`, {
      decoder: 'wasm', wasmHash: this.wasmHash, status, format,
    });
  }

  /**
   * Parse a single frame, using WASM when ready. `out` is reused when
   * supplied, which is what the main-thread ring consumer does.
   */
  parseFrame(input, offset = 0, out) {
    this.stats.parsed++;
    this.#assertUsable();
    if (!this.ready) {
      if (this.mode === 'js' && this.lastFallbackError === null && this.fatalError === null && this.initPromise === null) {
        // never initialised: pure-JS path
      }
      const frame = jsParseFrame(input, offset, out);
      this.stats.fallbackParsed++;
      return frame;
    }

    const bytes = toBytes(input);
    if (offset < 0 || offset + FRAME_BYTES > bytes.byteLength) {
      this.stats.errors++;
      throw new BinaryParseError('truncated', `need ${FRAME_BYTES} bytes at offset ${offset}`);
    }

    const { u8, f64 } = this.viewCache.views(this.memory);
    u8.set(bytes.subarray(offset, offset + FRAME_BYTES), this.inputPtr);

    let status = 0;
    try {
      status = this.exports.parse_frame(FRAME_BYTES) | 0;
    } catch (error) {
      const fallback = this.#noteFallback(error, 'frame');
      const frame = jsParseFrame(input, offset, out);
      try {
        Object.defineProperty(frame, 'fallbackError', { value: fallback, enumerable: false, configurable: true });
        Object.defineProperty(frame, 'errorClass', { value: 'WasmTrapFallback', enumerable: false, configurable: true });
      } catch {
        // exotic reusable frame object
      }
      this.stats.fallbackParsed++;
      return frame;
    }

    if (status !== 0) {
      throw this.#statusError(status, 'frame', bytes.subarray(offset, offset + FRAME_BYTES));
    }

    const base = this.outputPtr / 8;
    const seq = f64[base + 0];
    const ts = f64[base + 1];
    const lat = f64[base + 2];
    const lng = f64[base + 3];
    const accuracy = f64[base + 4];
    const kind = f64[base + 5] | 0;
    const declaredPriority = f64[base + 6] | 0;
    const flags = f64[base + 7] | 0;

    if (!KIND_NAME[kind] || !PRIORITY_NAME[declaredPriority]) {
      this.stats.errors++;
      throw decoderError('wasm_output', 'wasm parser returned an unknown kind/priority', {
        decoder: 'wasm', wasmHash: this.wasmHash, status, format: 'frame',
      });
    }

    const frame = out || {};
    frame.magic = 0x48454c50;
    frame.version = FRAME_VERSION;
    frame.kind = kind;
    frame.kindName = KIND_NAME[kind];
    frame.priority = priorityFor(kind, declaredPriority, flags);
    frame.flags = flags;
    frame.seq = seq;
    frame.ts = ts;
    frame.lat = lat;
    frame.lng = lng;
    frame.accuracy = accuracy;
    frame.bytes = FRAME_BYTES;
    this.stats.wasmParsed++;
    this.stats.viewRefreshes = this.viewCache.refreshCount;
    this.stats.recycledCount = this.viewCache.refreshCount;
    return frame;
  }

  parseBatch(input, count, options = {}) {
    this.#assertUsable();
    if (!this.ready) {
      this.stats.fallbackParsed += count ?? 0;
      return jsParseBatch(input, count, options);
    }
    const bytes = toBytes(input);
    const total = count ?? Math.floor(bytes.byteLength / FRAME_BYTES);
    const reuse = options.reuse === true;
    const out = options.reuseArray === true ? this.reusedBatch : [];
    if (options.reuseArray === true) out.length = 0;
    const chunkFrames = Math.max(1, Math.min(this.outputCap, Math.floor(this.inputCap / FRAME_BYTES)));

    for (let start = 0; start < total; start += chunkFrames) {
      const frames = Math.min(chunkFrames, total - start);
      const byteStart = start * FRAME_BYTES;
      const byteLength = frames * FRAME_BYTES;
      const { u8, f64 } = this.viewCache.views(this.memory);
      u8.set(bytes.subarray(byteStart, byteStart + byteLength), this.inputPtr);

      let parsed;
      try {
        parsed = this.exports.parse_batch(byteLength, frames) | 0;
        this.stats.wasmBatchCalls++;
      } catch (error) {
        const fallback = this.#noteFallback(error, 'frame');
        this.stats.fallbackParsed += total - start;
        const rest = jsParseBatch(bytes.subarray(byteStart), total - start, options);
        if (out.length === 0) {
          this.lastFallbackError = fallback;
          try {
            Object.defineProperty(rest, 'fallbackError', { value: fallback, enumerable: false, configurable: true });
            Object.defineProperty(rest, 'errorClass', { value: 'WasmTrapFallback', enumerable: false, configurable: true });
          } catch {
            // ignore non-extensible array
          }
          return rest;
        }
        const merged = out.concat(rest);
        try {
          Object.defineProperty(merged, 'fallbackError', { value: fallback, enumerable: false, configurable: true });
          Object.defineProperty(merged, 'errorClass', { value: 'WasmTrapFallback', enumerable: false, configurable: true });
        } catch {
          // ignore
        }
        return merged;
      }

      if (parsed < 0) {
        const badBytes = bytes.subarray(byteStart, byteStart + byteLength);
        const error = this.#statusError(parsed, 'frame', badBytes);
        if (parsed === -7 && options.stopOnError === false) {
          // Preserve per-frame error accounting without hiding the version check.
          const rest = jsParseBatch(bytes.subarray(byteStart), total - start, options);
          out.push(...rest);
          continue;
        }
        throw error;
      }
      if (parsed !== frames) {
        this.stats.errors++;
        throw decoderError('wasm_count_mismatch', `wasm parsed ${parsed} of ${frames} frames`, {
          decoder: 'wasm', wasmHash: this.wasmHash, status: parsed, format: 'frame',
        });
      }

      const base = this.outputPtr / 8;
      for (let i = 0; i < frames; i++) {
        const offset = base + i * 8;
        const kind = f64[offset + 5] | 0;
        const declaredPriority = f64[offset + 6] | 0;
        const flags = f64[offset + 7] | 0;
        let frame;
        if (reuse) {
          const poolIndex = start + i;
          frame = this.framePool[poolIndex];
          if (frame) this.stats.recycledCount++;
          else {
            frame = this.framePool[poolIndex] = {};
            this.stats.objectsCreated++;
          }
        } else {
          frame = {};
          this.stats.objectsCreated++;
        }
        frame.magic = 0x48454c50;
        frame.version = FRAME_VERSION;
        frame.kind = kind;
        frame.kindName = KIND_NAME[kind];
        frame.priority = priorityFor(kind, declaredPriority, flags);
        frame.flags = flags;
        frame.seq = f64[offset + 0];
        frame.ts = f64[offset + 1];
        frame.lat = f64[offset + 2];
        frame.lng = f64[offset + 3];
        frame.accuracy = f64[offset + 4];
        frame.bytes = FRAME_BYTES;
        out.push(frame);
      }
      this.stats.wasmParsed += parsed;
    }
    return out;
  }

  getStats() {
    return {
      ...this.stats,
      mode: this.mode,
      decoder: this.getIdentity().decoder,
      schemaVersion: this.schemaVersion,
      wasmHash: this.wasmHash ?? null,
      identity: this.getIdentity(),
      memoryTrace: this.getMemoryTrace(),
      ready: this.ready,
      lastError: this.lastError ? String(this.lastError.message || this.lastError) : null,
      lastFallbackError: this.lastFallbackError
        ? {
            errorClass: this.lastFallbackError.errorClass,
            message: String(this.lastFallbackError.message || this.lastFallbackError),
            ...(this.lastFallbackError.details || {}),
          }
        : null,
    };
  }
}

let sharedParser = null;

/** Lazily shared parser for the main thread. */
export function getTelemetryParser(options) {
  if (!sharedParser || options) sharedParser = new TelemetryWasmParser(options);
  return sharedParser;
}

export function resetTelemetryParser() {
  sharedParser = null;
}

export default TelemetryWasmParser;
