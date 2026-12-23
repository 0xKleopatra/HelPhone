/**
 * Decoder diagnostics for provenance gating and worker telemetry reporting.
 *
 * The binary readers record schema-version failures and WASM->JS trap
 * fallbacks here. `verifyProvenance()` consults the same process-local state
 * (and any batch reports supplied by callers) so a bundle cannot be attested
 * while a batch was mis-versioned or decoded only after a WASM trap.
 */

const state = {
  lastIdentity: null,
  schemaVersionFailures: [],
  trapFallbacks: [],
  batches: [],
};

function cloneDetails(error) {
  if (!error) return undefined;
  const details = error.details || error.telemetry || {};
  const out = {
    ...details,
    ...(error.expected !== undefined ? { expected: error.expected } : {}),
    ...(error.got !== undefined ? { got: error.got } : {}),
    ...(error.decoder !== undefined ? { decoder: error.decoder } : {}),
    ...(error.wasmHash !== undefined ? { wasmHash: error.wasmHash } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export function recordSchemaVersionFailure(error, extra = {}) {
  const entry = {
    errorClass: 'SchemaVersionError',
    timestamp: Date.now(),
    ...cloneDetails(error),
    ...extra,
  };
  state.schemaVersionFailures.push(entry);
  if (state.schemaVersionFailures.length > 64) state.schemaVersionFailures.shift();
  return entry;
}

export function recordTrapFallback(error, extra = {}) {
  const entry = {
    errorClass: 'WasmTrapFallback',
    timestamp: Date.now(),
    ...cloneDetails(error),
    ...extra,
  };
  state.trapFallbacks.push(entry);
  if (state.trapFallbacks.length > 64) state.trapFallbacks.shift();
  return entry;
}

export function recordDecoderIdentity(identity) {
  if (!identity) return;
  state.lastIdentity = {
    decoder: identity.decoder ?? 'js',
    schemaVersion: identity.schemaVersion ?? null,
    wasmHash: identity.wasmHash ?? null,
  };
}

export function recordBatchReport(report) {
  if (!report || typeof report !== 'object') return;
  const entry = {
    timestamp: Date.now(),
    decoder: report.decoder ?? report.identity?.decoder ?? null,
    schemaVersion: report.schemaVersion ?? report.identity?.schemaVersion ?? null,
    wasmHash: report.wasmHash ?? report.identity?.wasmHash ?? null,
    errorClass: report.errorClass ?? report.fallback?.errorClass ?? null,
    ...(report.details || report.telemetry ? { details: report.details || report.telemetry } : {}),
  };
  if (entry.errorClass === 'SchemaVersionError') {
    state.schemaVersionFailures.push(entry);
  } else if (entry.errorClass === 'WasmTrapFallback') {
    state.trapFallbacks.push(entry);
  } else if (report.identity) {
    recordDecoderIdentity(report.identity);
  }
  state.batches.push(entry);
  if (state.batches.length > 128) state.batches.shift();
}

export function getDecoderDiagnostics() {
  return {
    lastIdentity: state.lastIdentity ? { ...state.lastIdentity } : null,
    schemaVersionFailures: state.schemaVersionFailures.map((entry) => ({ ...entry })),
    trapFallbacks: state.trapFallbacks.map((entry) => ({ ...entry })),
    batches: state.batches.map((entry) => ({ ...entry })),
  };
}

export function resetDecoderDiagnostics() {
  state.lastIdentity = null;
  state.schemaVersionFailures.length = 0;
  state.trapFallbacks.length = 0;
  state.batches.length = 0;
}

export function refusalFromRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const errorClass = String(record.errorClass || record.error_class || record.name || (typeof record === 'string' ? record : ''));
  const details = record.details || record.telemetry;
  const explicitVersionMismatch =
    errorClass === 'SchemaVersionError' ||
    record.code === 'bad_version' ||
    record.code === 'schema_version_mismatch' ||
    record.code === 'bad_magic' && record.expected !== undefined && record.expected !== record.got ||
    record.schemaVersionMismatch === true ||
    record.versionCheck === false ||
    record.versionError === true ||
    (record.expected !== undefined &&
      record.got !== undefined &&
      record.expected !== record.got &&
      (record.decoder !== undefined || record.wasmHash !== undefined || details));
  if (explicitVersionMismatch) {
    return {
      reason: 'batch failed schema version check',
      errorClass: 'SchemaVersionError',
      details: details || {
        expected: record.expected,
        got: record.got,
        decoder: record.decoder,
        wasmHash: record.wasmHash ?? null,
      },
    };
  }
  const fallback =
    errorClass === 'WasmTrapFallback' ||
    record.fallback === true ||
    record.trapFallback === true ||
    Boolean(record.fallbackError) ||
    (typeof record.fallback === 'object' && record.fallback !== null);
  if (fallback) {
    return {
      reason: 'batch fell back after WASM trap',
      errorClass: 'WasmTrapFallback',
      details: details || record.fallback?.details || {
        decoder: record.decoder ?? 'js',
        schemaVersion: record.schemaVersion ?? null,
        wasmHash: record.wasmHash ?? null,
        fallbackFrom: 'wasm',
      },
    };
  }
  return null;
}

export function refusalFromDiagnostics(diagnostics) {
  if (!diagnostics) return null;
  if (Array.isArray(diagnostics)) {
    for (const record of diagnostics) {
      const refusal = refusalFromRecord(record);
      if (refusal) return refusal;
    }
    return null;
  }
  if (Array.isArray(diagnostics.schemaVersionFailures) && diagnostics.schemaVersionFailures.length) {
    const first = diagnostics.schemaVersionFailures[0];
    return {
      reason: 'batch failed schema version check',
      errorClass: 'SchemaVersionError',
      details: first.details || {
        expected: first.expected,
        got: first.got,
        decoder: first.decoder,
        wasmHash: first.wasmHash ?? null,
      },
    };
  }
  if (Array.isArray(diagnostics.trapFallbacks) && diagnostics.trapFallbacks.length) {
    const first = diagnostics.trapFallbacks[0];
    return {
      reason: 'batch fell back after WASM trap',
      errorClass: 'WasmTrapFallback',
      details: first.details || {
        decoder: first.decoder ?? 'js',
        schemaVersion: first.schemaVersion ?? null,
        wasmHash: first.wasmHash ?? null,
        fallbackFrom: 'wasm',
      },
    };
  }
  if (Array.isArray(diagnostics.batches)) {
    for (const record of diagnostics.batches) {
      const refusal = refusalFromRecord(record);
      if (refusal) return refusal;
    }
  }
  return null;
}

export default {
  recordSchemaVersionFailure,
  recordTrapFallback,
  recordDecoderIdentity,
  recordBatchReport,
  getDecoderDiagnostics,
  resetDecoderDiagnostics,
  refusalFromRecord,
  refusalFromDiagnostics,
};
