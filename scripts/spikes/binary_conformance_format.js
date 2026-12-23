/**
 * Canonical wire-format descriptions shared by the conformance corpus
 * generator, the Node runner, and the browser bundle.
 *
 * Keeping this module free of Node built-ins lets esbuild reuse it in the
 * Playwright browser-WASM leg.
 */

const KIND_NAME = {
  1: "location",
  2: "beacon",
  3: "heartbeat",
  4: "dispatch_ack",
  5: "dispatch_update",
};

const HEX = "0123456789abcdef";

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[(bytes[i] >> 4) & 15] + HEX[bytes[i] & 15];
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex || "").trim();
  if (clean.length % 2 !== 0) throw new Error("hex length must be even");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Wraps payload bytes at an unaligned byteOffset inside a larger buffer. */
export function unalignedView(bytes, prefix = 0) {
  const lead = Math.max(0, prefix | 0);
  const backing = new ArrayBuffer(lead + bytes.length + 3);
  const full = new Uint8Array(backing);
  full.fill(0xa5);
  full.set(bytes, lead);
  return new Uint8Array(backing, lead, bytes.length);
}

export function f64Bits(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, Number(value), false);
  return new DataView(buf).getBigUint64(0, false).toString(16).padStart(16, "0");
}

export function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, Number(value), false);
  return new DataView(buf).getUint32(0, false).toString(16).padStart(8, "0");
}

/**
 * Canonical string for a 40-byte frame protocol decode. Floating-point
 * values are compared by IEEE-754 bit pattern so JS/Rust never disagree on
 * decimal formatting.
 */
export function canonicalFrame(frame) {
  return [
    frame.version ?? 1,
    frame.kind ?? 0,
    frame.priority,
    frame.flags ?? 0,
    frame.seq >>> 0,
    f64Bits(frame.ts),
    f64Bits(frame.lat),
    f64Bits(frame.lng),
    f32Bits(frame.accuracy),
    frame.kindName ?? KIND_NAME[frame.kind] ?? "unknown",
  ].join("|");
}

/** Canonical string for position-buffer readers (id, kind, status, lat, lng, heading). */
export function canonicalPositions(out) {
  const n = out.count >>> 0;
  const parts = new Array(n);
  for (let i = 0; i < n; i++) {
    parts[i] = [
      out.id[i] >>> 0,
      out.kind[i] >>> 0,
      out.status[i] >>> 0,
      out.latE6[i] | 0,
      out.lngE6[i] | 0,
      out.headingCdeg[i] >>> 0,
    ].join(",");
  }
  return `${n}|${parts.join(";")}`;
}

/** Canonical JSON for a fully materialised decoded frame (all four codecs). */
export function canonicalFullFrame(frame) {
  const decoded = {
    schemaVersion: frame.schemaVersion ?? null,
    seq: frame.seq >>> 0,
    sentAtMs: frame.sentAtMs,
    objects: (frame.objects ?? []).map((o) => ({
      id: o.id >>> 0,
      kind: o.kind | 0,
      status: o.status | 0,
      priority: o.priority | 0,
      latE6: o.latE6 | 0,
      lngE6: o.lngE6 | 0,
      headingCdeg: o.headingCdeg | 0,
      speedCms: o.speedCms | 0,
      etaSeconds: o.etaSeconds >>> 0,
      requestId: o.requestId >>> 0,
      tsMs: o.tsMs,
      emergencyType: o.emergencyType ?? "",
      responder: o.responder ?? "",
      trail: Array.from(o.trail ?? []),
    })),
  };
  return JSON.stringify(decoded);
}

export function isSchemaVersionError(error) {
  return Boolean(
    error &&
      (error.errorClass === "SchemaVersionError" ||
        error.name === "SchemaVersionError" ||
        error.code === "bad_version" ||
        error.code === "schema_version_mismatch"),
  );
}

export function schemaVersionErrorStatus(error) {
  const got = error?.got === undefined ? error?.schemaVersion ?? null : error.got;
  return `bad_version:${got === undefined ? "null" : String(got)}`;
}

/** Normalised typed outcome for the 40-byte frame protocol. */
export function classifyFrameError(error) {
  if (isSchemaVersionError(error)) return schemaVersionErrorStatus(error);
  switch (error?.code) {
    case "truncated":
      return "truncated";
    case "bad_magic":
      return "bad_magic";
    case "bad_kind":
      return "bad_kind";
    case "bad_priority":
      return "bad_priority";
    case "non_finite":
      return "non_finite";
    case "bad_coordinates":
    case "bad_latitude":
    case "bad_longitude":
      return "bad_coordinates";
    default:
      return "malformed";
  }
}

/**
 * FlatBuffers/Cap'n Proto/Protobuf readers surface structural errors as JS
 * RangeError/Error and the WASM/Rust readers as negative status codes. Both
 * sides use the same two canonical classes: schema-version mismatch and
 * malformed.
 */
export function classifyStructuredError(error) {
  if (isSchemaVersionError(error)) return schemaVersionErrorStatus(error);
  return "malformed";
}

export function classifyWasmStructuredStatus(status, lastSchemaVersion = null) {
  if (status === -3) return `bad_version:${lastSchemaVersion === undefined || lastSchemaVersion === null ? "null" : String(lastSchemaVersion >>> 0)}`;
  return "malformed";
}

export function classifyWasmFrameStatus(status, lastSchemaVersion = null) {
  if (status === -3) return `bad_version:${lastSchemaVersion === undefined || lastSchemaVersion === null ? "null" : String(lastSchemaVersion >>> 0)}`;
  if (status === -1) return "truncated";
  if (status === -2) return "bad_magic";
  if (status === -4) return "bad_kind";
  if (status === -5) return "bad_priority";
  if (status === -6) return "non_finite";
  if (status === -7) return "bad_coordinates";
  return "malformed";
}

export default {
  bytesToHex,
  hexToBytes,
  unalignedView,
  f64Bits,
  f32Bits,
  canonicalFrame,
  canonicalPositions,
  canonicalFullFrame,
  isSchemaVersionError,
  schemaVersionErrorStatus,
  classifyFrameError,
  classifyStructuredError,
  classifyWasmStructuredStatus,
  classifyWasmFrameStatus,
};
