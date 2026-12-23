/**
 * Browser leg of the binary telemetry conformance harness.
 *
 * Bundled by scripts/spikes/binary_conformance.js with esbuild and run in
 * headless Chromium via Playwright. Exercises browser JS, browser WASM
 * (TelemetryWasmParser + createWasmPositionReader), schema-version mismatch
 * telemetry, and the 8,192-frame surge batch with a memory-page trace.
 */

import {
  createPositionBuffer,
  decodeFrame,
  parseBatch,
  parseFrame,
  readPositions,
} from "../../src/utils/binaryParser.js";
import { createWasmPositionReader, TelemetryWasmParser } from "../../src/utils/binaryParserWasm.js";
import { loadVerifiedWasm } from "../../src/utils/wasmLoader.js";
import {
  canonicalFrame,
  canonicalFullFrame,
  canonicalPositions,
  classifyFrameError,
  classifyStructuredError,
  isSchemaVersionError,
  schemaVersionErrorStatus,
  unalignedView,
  hexToBytes,
} from "./binary_conformance_format.js";

function structuredWasmStatus(error) {
  if (isSchemaVersionError(error)) return schemaVersionErrorStatus(error);
  return "malformed";
}

function telemetryOf(error) {
  if (!error) return null;
  return {
    errorClass: error.errorClass ?? error.name ?? null,
    expected: error.expected ?? error.details?.expected ?? null,
    got: error.got ?? error.details?.got ?? null,
    decoder: error.decoder ?? error.details?.decoder ?? null,
    wasmHash: error.wasmHash ?? error.details?.wasmHash ?? null,
    details: error.details ?? error.telemetry ?? null,
  };
}

function fail(list, name, message, detail) {
  list.push({ name, message, ...(detail ? { detail } : {}) });
}

export async function runBrowserConformance(options = {}) {
  const {
    corpusUrl = "/corpus.json",
    wasmUrl = "/telemetry_reader.wasm",
    shaUrl = "/telemetry_reader.wasm.sha256",
    surgeUrl = "/surge.bin",
    surgeMeta = {},
  } = options;
  const vectors = await (await fetch(corpusUrl, { cache: "no-store" })).json();
  const sha = (await (await fetch(shaUrl, { cache: "no-store" })).text()).trim().split(/\s+/)[0];

  const loaded = await loadVerifiedWasm({ url: wasmUrl, expectedSha256: sha, fetchImpl: fetch });
  const reader = await createWasmPositionReader(loaded.bytes, {
    wasmHash: loaded.sha256,
    initialCapacity: 256,
    initialInputBytes: 1 << 20,
  });

  const parser = new TelemetryWasmParser({
    wasmBytes: loaded.bytes,
    expectedSha256: sha,
    wasmUrl,
    shaUrl: undefined,
    timeoutMs: 5_000,
  });
  const ready = await parser.init();
  if (!ready) throw new Error(`browser WASM parser failed to initialise: ${String(parser.lastError?.message || parser.lastError)}`);

  const results = {
    js: { checked: 0, failed: [] },
    wasm: { checked: 0, failed: [], identity: parser.getIdentity(), versionMismatchTelemetry: [] },
    protobuf: { jsChecked: 0, failed: [] },
    surge: null,
  };

  for (const v of vectors) {
    const bytes = hexToBytes(v.hex);
    const view = v.unaligned ? unalignedView(bytes, v.unaligned) : bytes;
    const isFrame = v.format === "frame";
    const isProtobuf = v.format === "protobuf";

    // --- browser JS ---------------------------------------------------------
    try {
      if (isFrame) {
        try {
          const frame = parseFrame(view);
          results.js.checked++;
          const actual = canonicalFrame(frame);
          if (v.status !== "ok") fail(results.js.failed, v.name, `expected ${v.status}, JS decoded ok`);
          else if (actual !== v.expectedFrame) fail(results.js.failed, v.name, "JS frame mismatch", { actual, expected: v.expectedFrame });
        } catch (error) {
          results.js.checked++;
          const status = classifyFrameError(error);
          if (status !== v.status) fail(results.js.failed, v.name, `JS status ${status} != ${v.status}`, telemetryOf(error));
        }
      } else {
        let positions = null;
        let full = null;
        let positionError = null;
        let decodeError = null;
        try {
          const out = createPositionBuffer(1);
          readPositions(v.format, view, out);
          positions = canonicalPositions(out);
        } catch (error) {
          positionError = classifyStructuredError(error);
        }
        try {
          full = canonicalFullFrame(decodeFrame(v.format, view));
        } catch (error) {
          decodeError = classifyStructuredError(error);
        }
        results.js.checked++;
        if (isProtobuf) results.protobuf.jsChecked++;
        if (positionError || decodeError) {
          const status = positionError ?? decodeError;
          if (status !== v.status) fail(results.js.failed, v.name, `JS status ${status} != ${v.status}`, { positionError, decodeError });
        } else if (v.status !== "ok") {
          fail(results.js.failed, v.name, `expected ${v.status}, JS decoded ok`);
        } else {
          if (positions !== v.expectedPositions) fail(results.js.failed, v.name, "JS positions mismatch", { positions, expected: v.expectedPositions });
          if (full !== v.expectedFrame) fail(results.js.failed, v.name, "JS decode mismatch");
        }
      }
    } catch (error) {
      results.js.checked++;
      fail(results.js.failed, v.name, `JS harness error: ${String(error?.message || error)}`);
    }

    // --- browser WASM -------------------------------------------------------
    if (isFrame) {
      results.wasm.checked++;
      try {
        const frame = parser.parseFrame(view);
        const actual = canonicalFrame(frame);
        if (v.status !== "ok") fail(results.wasm.failed, v.name, `expected ${v.status}, WASM decoded ok`);
        else if (actual !== v.expectedFrame) fail(results.wasm.failed, v.name, "WASM frame mismatch", { actual, expected: v.expectedFrame });
      } catch (error) {
        const status = classifyFrameError(error);
        if (status !== v.status) fail(results.wasm.failed, v.name, `WASM status ${status} != ${v.status}`, telemetryOf(error));
        if (isSchemaVersionError(error)) {
          const t = telemetryOf(error);
          if (t.expected !== 1 || t.decoder !== "wasm" || !t.wasmHash) {
            fail(results.wasm.failed, v.name, "WASM SchemaVersionError telemetry incomplete", t);
          }
          if (results.wasm.versionMismatchTelemetry.length < 8) {
            results.wasm.versionMismatchTelemetry.push({ vector: v.name, ...t });
          }
        }
      }
    } else if (!isProtobuf) {
      results.wasm.checked++;
      try {
        reader.readPositions(v.format, view);
        if (v.status !== "ok") fail(results.wasm.failed, v.name, `expected ${v.status}, WASM decoded ok`);
        else {
          const actual = canonicalPositions(reader.positions);
          if (actual !== v.expectedPositions) fail(results.wasm.failed, v.name, "WASM positions mismatch", { actual, expected: v.expectedPositions });
        }
      } catch (error) {
        const status = structuredWasmStatus(error);
        if (status !== v.status) fail(results.wasm.failed, v.name, `WASM status ${status} != ${v.status}`, telemetryOf(error));
        if (isSchemaVersionError(error)) {
          const t = telemetryOf(error);
          if (t.expected !== 1 || t.decoder !== "wasm" || !t.wasmHash) {
            fail(results.wasm.failed, v.name, "WASM SchemaVersionError telemetry incomplete", t);
          }
          if (results.wasm.versionMismatchTelemetry.length < 8) {
            results.wasm.versionMismatchTelemetry.push({ vector: v.name, ...t });
          }
        }
      }
    }
  }

  // --- Surge batch + memory-page trace --------------------------------------
  const surgeResponse = await fetch(surgeUrl, { cache: "no-store" });
  const surgeBuffer = await surgeResponse.arrayBuffer();
  const surgeBytes = new Uint8Array(surgeBuffer);
  const surgeCount = Number(surgeMeta.count ?? 8192);
  const wasmStart = performance.now();
  let wasmFrames;
  let wasmError = null;
  try {
    wasmFrames = parser.parseBatch(surgeBytes, surgeCount, {});
  } catch (error) {
    wasmError = String(error?.stack || error?.message || error);
  }
  const wasmMs = performance.now() - wasmStart;
  const jsFrames = parseBatch(surgeBytes, surgeCount, {});
  let match = Boolean(wasmFrames) && wasmFrames.length === surgeCount && jsFrames.length === surgeCount;
  let mismatchAt = null;
  if (match) {
    for (let i = 0; i < surgeCount; i++) {
      const a = canonicalFrame(wasmFrames[i]);
      const b = canonicalFrame(jsFrames[i]);
      if (a !== b) {
        match = false;
        mismatchAt = { index: i, wasm: a, js: b };
        break;
      }
    }
  }
  const memoryTrace = parser.getMemoryTrace();
  results.surge = {
    count: surgeCount,
    bytes: surgeBytes.length,
    wasmMs: +wasmMs.toFixed(2),
    wasmError,
    jsWasmMatch: match,
    mismatchAt,
    first: wasmFrames?.[0] ? canonicalFrame(wasmFrames[0]) : null,
    last: wasmFrames?.[surgeCount - 1] ? canonicalFrame(wasmFrames[surgeCount - 1]) : null,
    expectedFirst: surgeMeta.first ?? null,
    expectedLast: surgeMeta.last ?? null,
    identity: parser.getIdentity(),
    memoryTrace,
    headroomBytes: memoryTrace?.headroomBytes ?? null,
    limitBytes: memoryTrace?.limitBytes ?? null,
    peakBytes: memoryTrace?.peakBytes ?? null,
  };

  results.browser = {
    wasmSha256: sha,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    userAgent: navigator.userAgent,
  };
  results.ok =
    results.js.failed.length === 0 &&
    results.wasm.failed.length === 0 &&
    results.protobuf.failed.length === 0 &&
    results.surge.wasmError === null &&
    results.surge.jsWasmMatch === true &&
    results.surge.first === results.surge.expectedFirst &&
    results.surge.last === results.surge.expectedLast &&
    results.surge.headroomBytes > 0 &&
    results.surge.peakBytes <= 512 * 1024 * 1024;
  return results;
}

export default runBrowserConformance;
