// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  WASM_CACHE_NAME, normalizeHash, planWasmCacheWrite, staleWasmEntries, wasmCacheKey,
} from '../src/lib/wasmCachePolicy.js';
import { createTelemetryWorkerProtocol } from '../src/lib/telemetryWorkerProtocol.js';
import { TelemetryIngestClient } from '../src/lib/telemetryWorkerClient.ts';
import { TelemetryPipeline, createMemoryExporter } from '../src/lib/telemetry.ts';
import { resetDecoderDiagnostics, recordSchemaVersionFailure, recordTrapFallback } from '../src/utils/telemetryDiagnostics.js';
import { verifyProvenance } from '../src/utils/verifyProvenance.js';

afterEach(() => resetDecoderDiagnostics());

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);

describe('versioned WASM cache policy', () => {
  it('keys cache entries by artifact hash and schema version', () => {
    const a = wasmCacheKey('https://app.test/telemetry_reader.wasm', { hash: hashA, schemaVersion: 1 });
    const b = wasmCacheKey('https://app.test/telemetry_reader.wasm', { hash: hashB, schemaVersion: 2 });
    expect(new URL(a).searchParams.get('v')).toBe(hashA);
    expect(new URL(a).searchParams.get('sv')).toBe('1');
    expect(a).not.toBe(b);
  });

  it('purges same-path stale artifacts and writes only verified online hashes', () => {
    const old = new Request(wasmCacheKey('https://app.test/reader.wasm', { hash: hashA, schemaVersion: 1 }));
    const current = wasmCacheKey('https://app.test/reader.wasm', { hash: hashB, schemaVersion: 2 });
    expect(staleWasmEntries([old], current)).toEqual([old]);
    expect(planWasmCacheWrite(current, { hash: hashB, schemaVersion: 2 }).cacheName).toBe(WASM_CACHE_NAME);
    expect(planWasmCacheWrite(current, { hash: 'stale', schemaVersion: 2 }).write).toBe(false);
    expect(normalizeHash(`${hashA}  reader.wasm`)).toBe(hashA);
  });
});

describe('provenance and decoder diagnostics', () => {
  it('refuses provenance attestation after a schema-version failure', async () => {
    recordSchemaVersionFailure({ expected: 1, got: 2, decoder: 'wasm', wasmHash: hashA });
    const result = await verifyProvenance({ fetchImpl: () => { throw new Error('must not fetch'); }, doc: {} });
    expect(result).toMatchObject({ status: 'unverified', reason: 'batch failed schema version check', errorClass: 'SchemaVersionError' });
    expect(result.details).toMatchObject({ expected: 1, got: 2, decoder: 'wasm', wasmHash: hashA });
  });

  it('refuses provenance attestation after a WASM trap fallback', async () => {
    recordTrapFallback({ decoder: 'js', schemaVersion: 1, wasmHash: hashA });
    const result = await verifyProvenance({ fetchImpl: () => { throw new Error('must not fetch'); }, doc: {} });
    expect(result).toMatchObject({ status: 'unverified', reason: 'batch fell back after WASM trap', errorClass: 'WasmTrapFallback' });
  });
});

describe('worker decoder identity', () => {
  it('includes decoder identity and fallback counters in parsed batch messages', async () => {
    const messages = [];
    const parser = {
      mode: 'wasm', ready: true, schemaVersion: 1, wasmHash: hashA,
      getIdentity: () => ({ decoder: 'wasm', schemaVersion: 1, wasmHash: hashA }),
      init: async () => true,
      parseBatch: () => [{ seq: 4, priority: 'critical' }],
    };
    const protocol = createTelemetryWorkerProtocol({ parser, postMessage: (message) => messages.push(message) });
    protocol.handle({ type: 'telemetry:parse', id: 8, buffer: new ArrayBuffer(40), count: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const parsed = messages.find((message) => message.type === 'telemetry:parsed');
    expect(parsed.identity).toEqual({ decoder: 'wasm', schemaVersion: 1, wasmHash: hashA });
    expect(parsed.stats.decoderBatches.wasm).toBe(1);
  });

  it('exports typed parser failures with decoder tags to telemetry', async () => {
    const exporter = createMemoryExporter();
    const pipeline = new TelemetryPipeline({ capacity: 16, exporter });
    const client = new TelemetryIngestClient({ pipeline });
    client.handleWorkerMessage({
      type: 'telemetry:error', id: 2, errorClass: 'SchemaVersionError', decoder: 'wasm',
      schemaVersion: 2, wasmHash: hashA, details: { expected: 1, got: 2 },
    });
    await client.flush();
    const span = exporter.batches.flat().find((item) => item.name === 'telemetry.decoder.failure');
    expect(span?.attributes).toMatchObject({
      'helphone.decoder': 'wasm', 'helphone.errorClass': 'SchemaVersionError',
      'helphone.schemaVersion': 2, 'helphone.wasmHash': hashA,
      'helphone.expected': 1, 'helphone.got': 2,
    });
  });
});
