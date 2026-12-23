#!/usr/bin/env node
/** Frozen multi-runtime telemetry conformance gate (ADR-014 / issue #684). */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  createPositionBuffer, decodeFrame, encodeFrame, parseBatch, parseFrame, readPositions,
} from '../../src/utils/binaryParser.js';
import { createWasmPositionReader, TelemetryWasmParser } from '../../src/utils/binaryParserWasm.js';
import { encodeSurgeBatch, SCHEMA_DIR, toolVersion } from './binary_official_codecs.js';
import { CORPUS_PATH, parseCorpus } from './binary_conformance_corpus.js';
import {
  canonicalFrame, canonicalFullFrame, canonicalPositions, classifyFrameError,
  classifyStructuredError, hexToBytes, unalignedView,
} from './binary_conformance_format.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WASM_PATH = join(ROOT, 'src/wasm/telemetry_reader.wasm');
const SCHEMA_VERSION = 1;
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args[i + 1];
};

function checkNode(vectors, wasmPositions, wasmFrames) {
  const report = { vectors: vectors.length, checked: 0, failures: [] };
  const fail = (vector, decoder, expected, actual) => report.failures.push({ name: vector.name, decoder, expected, actual });
  for (const vector of vectors) {
    const bytes = hexToBytes(vector.hex);
    const input = vector.unaligned ? unalignedView(bytes, vector.unaligned) : bytes;
    if (vector.format === 'frame') {
      let status = 'ok';
      try {
        const actual = canonicalFrame(parseFrame(input));
        if (vector.status !== 'ok') fail(vector, 'node-js', vector.status, 'ok');
        else if (actual !== vector.expectedFrame) fail(vector, 'node-js', vector.expectedFrame, actual);
      } catch (error) {
        status = classifyFrameError(error);
        if (status !== vector.status) fail(vector, 'node-js', vector.status, status);
      }
      try {
        const actual = canonicalFrame(wasmFrames.parseFrame(input));
        if (vector.status !== 'ok') fail(vector, 'node-wasm', vector.status, 'ok');
        else if (actual !== vector.expectedFrame) fail(vector, 'node-wasm', vector.expectedFrame, actual);
      } catch (error) {
        const actual = classifyFrameError(error);
        if (actual !== vector.status) fail(vector, 'node-wasm', vector.status, actual);
      }
    } else {
      let positions = '';
      let full = '';
      let status = 'ok';
      try {
        const out = createPositionBuffer(1);
        readPositions(vector.format, input, out);
        positions = canonicalPositions(out);
        full = canonicalFullFrame(decodeFrame(vector.format, input));
        if (vector.status !== 'ok') fail(vector, 'node-js', vector.status, 'ok');
        else {
          if (positions !== vector.expectedPositions) fail(vector, 'node-js-positions', vector.expectedPositions, positions);
          if (full !== vector.expectedFrame) fail(vector, 'node-js-frame', vector.expectedFrame, full);
        }
      } catch (error) {
        status = classifyStructuredError(error);
        if (status !== vector.status) fail(vector, 'node-js', vector.status, status);
      }
      if (vector.format === 'flatbuffers' || vector.format === 'capnp') {
        try {
          wasmPositions.readPositions(vector.format, input);
          const actual = canonicalPositions(wasmPositions.positions);
          if (vector.status !== 'ok') fail(vector, 'node-wasm', vector.status, 'ok');
          else if (actual !== vector.expectedPositions) fail(vector, 'node-wasm', vector.expectedPositions, actual);
        } catch (error) {
          const actual = error?.expected !== undefined ? `bad_version:${error.got}` : 'malformed';
          if (actual !== vector.status) fail(vector, 'node-wasm', vector.status, actual);
        }
      }
    }
    report.checked++;
  }
  return report;
}

async function runBrowser(vectors, wasmBytes, sha, surgeBytes, expectedFirst, expectedLast) {
  const temp = mkdtempSync(join(tmpdir(), 'helphone-binary-conformance-'));
  const bundlePath = join(temp, 'browser.js');
  const entry = join(ROOT, 'scripts/spikes/binary_conformance_browser.js');
  await build({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'esm', external: ['node:crypto'], outfile: bundlePath });
  const assets = {
    '/': ['<!doctype html><meta charset="utf-8">', 'text/html'],
    '/bundle.js': [readFileSync(bundlePath), 'text/javascript'],
    '/corpus.json': [JSON.stringify(vectors), 'application/json'],
    '/surge.bin': [Buffer.from(surgeBytes), 'application/octet-stream'],
    '/telemetry_reader.wasm': [Buffer.from(wasmBytes), 'application/wasm'],
    '/telemetry_reader.wasm.sha256': [`${sha}  telemetry_reader.wasm\n`, 'text/plain'],
  };
  const server = createServer((req, res) => {
    const asset = assets[new URL(req.url || '/', 'http://localhost').pathname];
    if (!asset) return res.writeHead(404).end('not found');
    res.writeHead(200, {
      'content-type': asset[1],
      'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'credentialless',
    });
    res.end(asset[0]);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    const paths = [process.env.CHROMIUM_PATH, chromium.executablePath(), '/opt/google/chrome/chrome'].filter(Boolean);
    const executablePath = paths.find((path) => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    await page.goto(origin);
    return await page.evaluate(async ({ base, first, last }) => {
      const { runBrowserConformance } = await import(`${base}/bundle.js`);
      return runBrowserConformance({
        corpusUrl: `${base}/corpus.json`, wasmUrl: `${base}/telemetry_reader.wasm`,
        shaUrl: `${base}/telemetry_reader.wasm.sha256`, surgeUrl: `${base}/surge.bin`,
        surgeMeta: { count: 8192, first, last },
      });
    }, { base: origin, first: expectedFirst, last: expectedLast });
  } finally {
    await browser?.close();
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const vectors = parseCorpus(readFileSync(CORPUS_PATH, 'utf8'));
  const fuzz = vectors.filter((v) => v.group === 'fuzz').length;
  if (vectors.length < 50 || fuzz < 15) throw new Error(`corpus threshold failed: ${vectors.length} total, ${fuzz} fuzz`);
  const wasmBytes = readFileSync(WASM_PATH);
  const sidecar = readFileSync(`${WASM_PATH}.sha256`, 'utf8').trim().split(/\s+/)[0];
  const wasmPositions = await createWasmPositionReader(wasmBytes, { initialCapacity: 32 });
  const wasmFrames = new TelemetryWasmParser({ wasmBytes, expectedSha256: sidecar });
  await wasmFrames.init();
  const report = {
    generatedAt: new Date().toISOString(),
    versions: { node: process.version, schemaVersion: SCHEMA_VERSION, wasmSha256: sidecar },
    corpus: { total: vectors.length, fuzz, nonFuzz: vectors.length - fuzz },
    node: checkNode(vectors, wasmPositions, wasmFrames),
    rustNative: null,
    browser: null,
    surge: null,
    reference: { protoc: toolVersion('protoc'), protobufVectorsChecked: 0, failures: [] },
  };

  if (report.reference.protoc) {
    for (const vector of vectors.filter((item) => item.format === 'protobuf' && item.group !== 'fuzz')) {
      const bytes = Buffer.from(vector.hex, 'hex');
      try {
        const text = execFileSync('protoc', [
          '-I', SCHEMA_DIR, '--decode=helphone.telemetry.TelemetryFrame', 'telemetry.proto',
        ], { cwd: ROOT, input: bytes, timeout: 10000 });
        const roundTrip = execFileSync('protoc', [
          '-I', SCHEMA_DIR, '--encode=helphone.telemetry.TelemetryFrame', 'telemetry.proto',
        ], { cwd: ROOT, input: text, timeout: 10000 });
        if (!roundTrip.equals(bytes)) throw new Error('protoc decode/encode bytes differ');
        report.reference.protobufVectorsChecked++;
      } catch (error) {
        report.reference.failures.push({ vector: vector.name, error: String(error.message || error) });
      }
    }
  } else {
    report.reference.failures.push({ tool: 'protoc', reason: 'not installed' });
  }

  try {
    execFileSync('cargo', ['test', '--manifest-path', 'src/wasm/telemetry_reader/Cargo.toml', '--offline'], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
    report.rustNative = { ok: true, corpus: vectors.length, command: 'cargo test --manifest-path src/wasm/telemetry_reader/Cargo.toml --offline' };
  } catch (error) {
    report.rustNative = { ok: false, error: String(error.stderr || error.message).slice(-6000) };
  }

  const surgeCount = 8192;
  const surgeBytes = encodeSurgeBatch(surgeCount);
  const expectedFirst = canonicalFrame(parseFrame(surgeBytes.subarray(0, 40)));
  const expectedLast = canonicalFrame(parseFrame(surgeBytes.subarray(surgeBytes.length - 40)));
  let wasmFramesResult = null;
  let wasmError = null;
  const wasmStart = performance.now();
  try { wasmFramesResult = wasmFrames.parseBatch(surgeBytes, surgeCount, {}); }
  catch (error) { wasmError = `${error.name}: ${error.message}`; }
  const wasmMs = performance.now() - wasmStart;
  const jsStart = performance.now();
  const jsFrames = parseBatch(surgeBytes, surgeCount, {});
  const jsMs = performance.now() - jsStart;
  const memoryTrace = wasmFrames.getMemoryTrace();
  const surgeMatch = wasmFramesResult?.length === surgeCount && jsFrames.length === surgeCount &&
    canonicalFrame(wasmFramesResult[0]) === canonicalFrame(jsFrames[0]) &&
    canonicalFrame(wasmFramesResult[surgeCount - 1]) === canonicalFrame(jsFrames[surgeCount - 1]);
  report.surge = {
    frames: surgeCount, bytes: surgeBytes.length, wasmMs: +wasmMs.toFixed(2), jsMs: +jsMs.toFixed(2),
    wasmError, parity: surgeMatch, first: canonicalFrame(wasmFramesResult?.[0] || {}),
    last: canonicalFrame(wasmFramesResult?.[surgeCount - 1] || {}), expectedFirst, expectedLast,
    memoryTrace, under512MiB: memoryTrace.peakBytes <= 512 * 1024 * 1024,
  };

  try { report.browser = await runBrowser(vectors, wasmBytes, sidecar, surgeBytes, expectedFirst, expectedLast); }
  catch (error) { report.browser = { ok: false, error: String(error.stack || error.message || error) }; }

  report.ok = report.node.failures.length === 0 && report.rustNative.ok === true &&
    report.reference.failures.length === 0 &&
    report.surge.wasmError === null && report.surge.parity && report.surge.under512MiB && report.browser?.ok === true;
  const output = arg('out', join(ROOT, 'docs/spikes/results/binary-conformance-v2.json'));
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nWrote ${output}`);
  if (!report.ok) process.exitCode = 1;
}

await main();
