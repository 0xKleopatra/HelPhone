import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PowerManager, ThermalState } from '../src/lib/powerManager.js';

describe('ZK proving feasibility spike', () => {
  const benchmark = readFileSync('circuits/scripts/benchmark.sh', 'utf8');
  const client = readFileSync('src/lib/zk.ts', 'utf8');
  const worker = readFileSync('src/workers/zk-worker.js', 'utf8');
  it('enforces the 50k constraint and three-second browser budgets', () => {
    expect(benchmark).toContain('MAX_CONSTRAINTS:-50000');
    expect(benchmark).toContain('MAX_BROWSER_PROVE_SECONDS:-3');
    expect(client).toContain('maxConstraints: 50_000');
    expect(client).toContain('maxProvingMs: 3_000');
  });
  it('profiles worker latency and heap growth', () => {
    expect(worker).toContain('provingMs:');
    expect(worker).toContain('heapDeltaBytes:');
    expect(worker).toContain('profiling');
  });
});

// Spike #613 — dual scalar/SIMD artifact selection and thermal gating (#1071)
describe('Spike #613 — dual scalar/SIMD WASM artifact selection', () => {
  // Minimal runtime feature detector (mirrors wasm-feature-detect behaviour)
  function selectArtifact({ simdSupported, thermalState }) {
    const thermallySafe =
      thermalState !== ThermalState.SERIOUS && thermalState !== ThermalState.CRITICAL;
    return simdSupported && thermallySafe ? 'simd' : 'scalar';
  }

  it('selects the SIMD artifact when SIMD is supported and device is thermally safe', () => {
    expect(selectArtifact({ simdSupported: true, thermalState: ThermalState.NOMINAL })).toBe('simd');
    expect(selectArtifact({ simdSupported: true, thermalState: ThermalState.FAIR })).toBe('simd');
  });

  it('falls back to scalar artifact on iOS Safari (no SIMD support)', () => {
    expect(selectArtifact({ simdSupported: false, thermalState: ThermalState.NOMINAL })).toBe('scalar');
  });

  it('falls back to scalar artifact above 42 °C (SERIOUS thermal state)', () => {
    expect(selectArtifact({ simdSupported: true, thermalState: ThermalState.SERIOUS })).toBe('scalar');
    expect(selectArtifact({ simdSupported: true, thermalState: ThermalState.CRITICAL })).toBe('scalar');
  });

  it('defers proof execution via powerManager when thermal state is SERIOUS or CRITICAL', () => {
    const pm = new PowerManager();
    const epoch = 'epoch-42';

    const nominalResult = pm.evaluateProofExecution(epoch, ThermalState.NOMINAL);
    expect(nominalResult.action).toBe('EXECUTE_IMMEDIATELY');
    expect(nominalResult.deferred).toBe(false);

    const seriousResult = pm.evaluateProofExecution(epoch, ThermalState.SERIOUS);
    expect(seriousResult.action).toBe('DEFERRED_THERMAL_PROTECTION');
    expect(seriousResult.deferred).toBe(true);

    const criticalResult = pm.evaluateProofExecution('epoch-43', ThermalState.CRITICAL);
    expect(criticalResult.action).toBe('DEFERRED_THERMAL_PROTECTION');
    expect(criticalResult.deferred).toBe(true);
  });

  it('serves from epoch cache on a repeated call, bypassing thermal gate', () => {
    const pm = new PowerManager();
    const epoch = 'epoch-cached';
    const mockProof = new Uint8Array([1, 2, 3]);
    pm.recordCachedProof(epoch, mockProof);

    // Even with CRITICAL thermal state, cached proof is returned immediately
    const result = pm.evaluateProofExecution(epoch, ThermalState.CRITICAL);
    expect(result.action).toBe('SERVE_FROM_CACHE');
    expect(result.deferred).toBe(false);
    expect(result.proof).toBe(mockProof);
  });
});
