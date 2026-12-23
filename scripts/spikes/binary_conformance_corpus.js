#!/usr/bin/env node
/**
 * Frozen conformance corpus for ADR-014 / issue #684.
 *
 * Generates deterministic vectors (aligned, unaligned, empty, edge, fuzz,
 * truncation and version mismatch) and freezes their expected outcome into
 * `test/fixtures/binary-conformance-corpus.tsv`. The Node runner, browser
 * bundle, and Rust `cargo test` all read the same frozen file.
 *
 * Regenerate explicitly (review the diff):
 *   node scripts/spikes/binary_conformance_corpus.js --write
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SCHEMA_VERSION,
  createPositionBuffer,
  decodeFrame,
  encodeFrame,
  generateMapObjects,
  parseFrame,
  readPositions,
} from "../../src/utils/binaryParser.js";
import {
  bytesToHex,
  canonicalFrame,
  canonicalFullFrame,
  canonicalPositions,
  classifyFrameError,
  classifyStructuredError,
  unalignedView,
} from "./binary_conformance_format.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const CORPUS_PATH = join(ROOT, "test/fixtures/binary-conformance-corpus.tsv");
export const CORPUS_HEADER = "# name\tformat\thex\tunaligned\tgroup\tstatus\texpectedPositions\texpectedFrame";

const asBytes = (input) => {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError("expected bytes");
};

function edgeObject(overrides = {}) {
  return {
    id: 0xffffffff,
    kind: 1,
    status: 3,
    priority: 3,
    latE6: -89_999_999,
    lngE6: -179_999_999,
    headingCdeg: 35_999,
    speedCms: 65_535,
    etaSeconds: 0xffffffff,
    requestId: 0x7fffffff,
    tsMs: 2 ** 53 - 1,
    emergencyType: "Ọ̀ṣun flood 🌊 \"quoted\" \\ back",
    responder: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    trail: Int32Array.from([-2147483648, 2147483647, 0, -1, 1, 0]),
    ...overrides,
  };
}

const zeroObject = {
  id: 0,
  kind: 0,
  status: 0,
  priority: 0,
  latE6: 0,
  lngE6: 0,
  headingCdeg: 0,
  speedCms: 0,
  etaSeconds: 0,
  requestId: 0,
  tsMs: 0,
  emergencyType: "",
  responder: "",
  trail: new Int32Array(0),
};

const FRAMES = {
  empty: { seq: 0, sentAtMs: 0, schemaVersion: SCHEMA_VERSION, objects: [] },
  edge: {
    seq: 0xffffffff,
    sentAtMs: 1_790_000_000_000.25,
    schemaVersion: SCHEMA_VERSION,
    objects: [
      edgeObject(),
      zeroObject,
      edgeObject({ id: 42, latE6: 89_999_999, lngE6: 180_000_000, kind: 0, status: 1, priority: 1 }),
    ],
  },
  generated8: {
    seq: 17,
    sentAtMs: 1_790_000_000_123,
    schemaVersion: SCHEMA_VERSION,
    objects: generateMapObjects(8, { seed: 11 }),
  },
  generated40: {
    seq: 18,
    sentAtMs: 1_790_000_000_456,
    schemaVersion: SCHEMA_VERSION,
    objects: generateMapObjects(40, { seed: 12 }),
  },
};

const FRAME_PROTOCOL = [
  {
    name: "frame/edge-aligned",
    frame: {
      version: 1,
      kind: 5,
      priority: 2,
      flags: 1,
      seq: 0xffffffff,
      ts: 1_790_000_000_001.25,
      lat: -89.999999,
      lng: -179.999999,
      accuracy: 12.5,
    },
  },
  {
    name: "frame/heartbeat",
    frame: {
      version: 1,
      kind: 3,
      priority: 0,
      flags: 0,
      seq: 7,
      ts: 1_790_000_000_002,
      lat: 6.5,
      lng: 3.3,
      accuracy: 5,
    },
  },
  {
    name: "frame/dispatch-ack",
    frame: {
      version: 1,
      kind: 4,
      priority: 1,
      flags: 0,
      seq: 8,
      ts: 1_790_000_000_003,
      lat: -33.8688,
      lng: 151.2093,
      accuracy: 8.25,
    },
  },
];

function cloneBytes(input) {
  return new Uint8Array(asBytes(input));
}

function u32le(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value >>> 0, true);
}

function setFloat64(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setFloat64(offset, value, true);
}

function setFloat32(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setFloat32(offset, value, true);
}

/** Builds the canonical vector record and validates JS read/decode agreement. */
function makeVector(name, format, inputBytes, { unaligned = 0, group = "vector" } = {}) {
  const bytes = cloneBytes(inputBytes);
  const view = unaligned ? unalignedView(bytes, unaligned) : bytes;

  if (format === "frame") {
    try {
      const frame = parseFrame(view);
      return {
        name,
        format,
        hex: bytesToHex(bytes),
        unaligned,
        group,
        status: "ok",
        expectedPositions: "",
        expectedFrame: canonicalFrame(frame),
      };
    } catch (error) {
      return {
        name,
        format,
        hex: bytesToHex(bytes),
        unaligned,
        group,
        status: classifyFrameError(error),
        expectedPositions: "",
        expectedFrame: "",
      };
    }
  }

  let positions = null;
  let decoded = null;
  let positionError = null;
  let decodeError = null;
  try {
    const out = createPositionBuffer(1);
    readPositions(format, view, out);
    positions = canonicalPositions(out);
  } catch (error) {
    positionError = classifyStructuredError(error);
  }
  try {
    decoded = canonicalFullFrame(decodeFrame(format, view));
  } catch (error) {
    decodeError = classifyStructuredError(error);
  }

  if (positionError || decodeError) {
    if (!positionError && decodeError) {
      throw new Error(`${name}: readPositions succeeded but decodeFrame failed (${decodeError})`);
    }
    if (positionError && !decodeError) {
      throw new Error(`${name}: decodeFrame succeeded but readPositions failed (${positionError})`);
    }
    if (positionError !== decodeError) {
      throw new Error(`${name}: error class mismatch positions=${positionError} decode=${decodeError}`);
    }
    return {
      name,
      format,
      hex: bytesToHex(bytes),
      unaligned,
      group,
      status: positionError,
      expectedPositions: "",
      expectedFrame: "",
    };
  }

  return {
    name,
    format,
    hex: bytesToHex(bytes),
    unaligned,
    group,
    status: "ok",
    expectedPositions: positions,
    expectedFrame: decoded,
  };
}

export function buildConformanceVectors() {
  const vectors = [];
  const push = (name, format, bytes, options) => vectors.push(makeVector(name, format, bytes, options));

  // --- 40-byte frame protocol -------------------------------------------------
  for (const { name, frame } of FRAME_PROTOCOL) {
    push(name, "frame", encodeFrame(frame));
  }
  const unalignedFrame = encodeFrame(FRAME_PROTOCOL[0].frame);
  for (const prefix of [1, 2, 3]) {
    push(`frame/unaligned-${prefix}`, "frame", unalignedFrame, { unaligned: prefix });
  }
  const version2Frame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  version2Frame[4] = 2;
  push("frame/version-2", "frame", version2Frame);
  const version0Frame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  version0Frame[4] = 0;
  push("frame/version-0", "frame", version0Frame);
  const badMagicFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  badMagicFrame[0] ^= 0x01;
  push("frame/fuzz/bad-magic", "frame", badMagicFrame, { group: "fuzz" });
  const badKindFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  badKindFrame[5] = 9;
  push("frame/fuzz/bad-kind", "frame", badKindFrame, { group: "fuzz" });
  const badPriorityFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  badPriorityFrame[6] = 7;
  push("frame/fuzz/bad-priority", "frame", badPriorityFrame, { group: "fuzz" });
  const nanFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  setFloat64(nanFrame, 12, Number.NaN);
  push("frame/fuzz/non-finite", "frame", nanFrame, { group: "fuzz" });
  const badLatFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  setFloat64(badLatFrame, 20, 100);
  push("frame/fuzz/bad-latitude", "frame", badLatFrame, { group: "fuzz" });
  const badLngFrame = cloneBytes(encodeFrame(FRAME_PROTOCOL[1].frame));
  setFloat64(badLngFrame, 28, -200);
  push("frame/fuzz/bad-longitude", "frame", badLngFrame, { group: "fuzz" });
  push("frame/fuzz/truncated", "frame", asBytes(encodeFrame(FRAME_PROTOCOL[1].frame)).slice(0, 20), { group: "fuzz" });

  // --- FlatBuffers ------------------------------------------------------------
  const fb = {
    empty: asBytes(encodeFrame("flatbuffers", FRAMES.empty)),
    edge: asBytes(encodeFrame("flatbuffers", FRAMES.edge)),
    gen8: asBytes(encodeFrame("flatbuffers", FRAMES.generated8)),
    gen40: asBytes(encodeFrame("flatbuffers", FRAMES.generated40)),
  };
  push("flatbuffers/empty", "flatbuffers", fb.empty);
  push("flatbuffers/edge", "flatbuffers", fb.edge);
  push("flatbuffers/generated-8", "flatbuffers", fb.gen8);
  push("flatbuffers/generated-40", "flatbuffers", fb.gen40);
  for (const prefix of [1, 2, 3]) {
    push(`flatbuffers/unaligned-${prefix}`, "flatbuffers", fb.gen8, { unaligned: prefix });
  }
  push(
    "flatbuffers/version-2",
    "flatbuffers",
    encodeFrame("flatbuffers", { ...FRAMES.generated8, schemaVersion: 2 }),
  );
  push(
    "flatbuffers/version-0",
    "flatbuffers",
    encodeFrame("flatbuffers", { ...FRAMES.generated8, schemaVersion: 0 }),
  );
  push("flatbuffers/fuzz/truncated-20", "flatbuffers", fb.gen8.slice(0, 20), { group: "fuzz" });
  push("flatbuffers/fuzz/schema-2", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const root = new DataView(b.buffer).getUint32(0, true);
    u32le(b, root + 20, 2);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/schema-slot-removed", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const root = new DataView(b.buffer).getUint32(0, true);
    const vtable = root - new DataView(b.buffer).getInt32(root, true);
    // Slots are 4 bytes each starting at 4: seq@4, sentAtMs@6, objects@8, schemaVersion@10.
    new DataView(b.buffer).setUint16(vtable + 10, 0, true);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/vtable-shrunk", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const root = new DataView(b.buffer).getUint32(0, true);
    const vtable = root - new DataView(b.buffer).getInt32(root, true);
    new DataView(b.buffer).setUint16(vtable, 8, true);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/objects-slot-cleared", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const root = new DataView(b.buffer).getUint32(0, true);
    const vtable = root - new DataView(b.buffer).getInt32(root, true);
    new DataView(b.buffer).setUint16(vtable + 8, 0, true);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/count-plus-one", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const view = new DataView(b.buffer);
    const root = view.getUint32(0, true);
    const vtable = root - view.getInt32(root, true);
    const off = view.getUint16(vtable + 8, true);
    const vec = root + off + view.getUint32(root + off, true);
    view.setUint32(vec, view.getUint32(vec, true) + 1, true);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/object-lat-shifted", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    const view = new DataView(b.buffer);
    const root = view.getUint32(0, true);
    const vtable = root - view.getInt32(root, true);
    const off = view.getUint16(vtable + 8, true);
    const vec = root + off + view.getUint32(root + off, true);
    const firstObj = vec + 4 + view.getUint32(vec + 4, true);
    view.setInt32(firstObj + 16, view.getInt32(firstObj + 16, true) + 12345, true);
    return b;
  })(), { group: "fuzz" });
  push("flatbuffers/fuzz/tail-byte-flip", "flatbuffers", (() => {
    const b = cloneBytes(fb.gen8);
    b[b.length - 2] ^= 0x20;
    return b;
  })(), { group: "fuzz" });

  // --- Cap'n Proto ------------------------------------------------------------
  const cp = {
    empty: asBytes(encodeFrame("capnp", FRAMES.empty)),
    edge: asBytes(encodeFrame("capnp", FRAMES.edge)),
    gen8: asBytes(encodeFrame("capnp", FRAMES.generated8)),
    gen40: asBytes(encodeFrame("capnp", FRAMES.generated40)),
  };
  push("capnp/empty", "capnp", cp.empty);
  push("capnp/edge", "capnp", cp.edge);
  push("capnp/generated-8", "capnp", cp.gen8);
  push("capnp/generated-40", "capnp", cp.gen40);
  for (const prefix of [1, 2, 3]) {
    push(`capnp/unaligned-${prefix}`, "capnp", cp.gen8, { unaligned: prefix });
  }
  push("capnp/version-2", "capnp", encodeFrame("capnp", { ...FRAMES.generated8, schemaVersion: 2 }));
  push("capnp/version-0", "capnp", encodeFrame("capnp", { ...FRAMES.generated8, schemaVersion: 0 }));
  // Header: 8 bytes, segment starts at 8, root pointer at 8..15, frame struct at 16; schemaVersion at +4.
  push("capnp/fuzz/schema-2", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    u32le(b, 20, 2);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/schema-0xffffffff", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    u32le(b, 20, 0xffffffff);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/too-many-segments", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    u32le(b, 0, 600);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/segment-size", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    const view = new DataView(b.buffer);
    view.setUint32(4, view.getUint32(4, true) + 10_000, true);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/truncated-20", "capnp", cp.gen8.slice(0, 20), { group: "fuzz" });
  push("capnp/fuzz/root-not-struct", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    const view = new DataView(b.buffer);
    view.setUint32(8, view.getUint32(8, true) | 1, true);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/list-not-list", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    const view = new DataView(b.buffer);
    view.setUint32(32, view.getUint32(32, true) & ~1, true);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/count-plus-one", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    const view = new DataView(b.buffer);
    const tag = 40;
    const n = view.getUint32(tag, true) >>> 2;
    view.setUint32(tag, ((n + 1) << 2) >>> 0, true);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/object-heading-shifted", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    const view = new DataView(b.buffer);
    // First object starts at tag + 8 = 48; heading is byte offset 20 in the struct.
    const heading = view.getUint16(48 + 20, true);
    view.setUint16(48 + 20, (heading + 37) % 36000, true);
    return b;
  })(), { group: "fuzz" });
  push("capnp/fuzz/tail-byte-flip", "capnp", (() => {
    const b = cloneBytes(cp.gen8);
    b[b.length - 1] ^= 0x04;
    return b;
  })(), { group: "fuzz" });

  // --- Protobuf ---------------------------------------------------------------
  const pb = {
    empty: asBytes(encodeFrame("protobuf", FRAMES.empty)),
    edge: asBytes(encodeFrame("protobuf", FRAMES.edge)),
    gen8: asBytes(encodeFrame("protobuf", FRAMES.generated8)),
    gen40: asBytes(encodeFrame("protobuf", FRAMES.generated40)),
  };
  push("protobuf/empty", "protobuf", pb.empty);
  push("protobuf/edge", "protobuf", pb.edge);
  push("protobuf/generated-8", "protobuf", pb.gen8);
  push("protobuf/generated-40", "protobuf", pb.gen40);
  for (const prefix of [1, 2, 3]) {
    push(`protobuf/unaligned-${prefix}`, "protobuf", pb.gen8, { unaligned: prefix });
  }
  push("protobuf/version-2", "protobuf", encodeFrame("protobuf", { ...FRAMES.generated8, schemaVersion: 2 }));
  push("protobuf/version-0", "protobuf", encodeFrame("protobuf", { ...FRAMES.generated8, schemaVersion: 0 }));
  push("protobuf/fuzz/tail-byte-flip", "protobuf", (() => {
    const b = cloneBytes(pb.gen8);
    b[b.length - 1] ^= 0x03;
    return b;
  })(), { group: "fuzz" });
  push("protobuf/fuzz/truncated-20", "protobuf", pb.gen8.slice(0, 20), { group: "fuzz" });
  push("protobuf/fuzz/truncated-tail", "protobuf", pb.gen8.slice(0, pb.gen8.length - 1), { group: "fuzz" });
  push("protobuf/fuzz/field4-tag-flip", "protobuf", (() => {
    const b = cloneBytes(pb.gen8);
    b[b.length - 2] ^= 0x08;
    return b;
  })(), { group: "fuzz" });
  push("protobuf/fuzz/body-byte-flip", "protobuf", (() => {
    const b = cloneBytes(pb.gen8);
    b[Math.floor(b.length / 3)] ^= 0x10;
    return b;
  })(), { group: "fuzz" });
  push("protobuf/fuzz/body-byte-flip-2", "protobuf", (() => {
    const b = cloneBytes(pb.gen8);
    b[Math.floor(b.length / 2)] ^= 0x04;
    return b;
  })(), { group: "fuzz" });

  return vectors;
}

export function serializeCorpus(vectors) {
  const lines = [CORPUS_HEADER];
  for (const v of vectors) {
    const fields = [
      v.name,
      v.format,
      v.hex,
      String(v.unaligned ?? 0),
      v.group,
      v.status,
      v.expectedPositions ?? "",
      v.expectedFrame ?? "",
    ];
    for (const field of fields) {
      if (/[\t\r\n]/.test(field)) throw new Error(`unsafe TSV field in ${v.name}`);
    }
    lines.push(fields.join("\t"));
  }
  return `${lines.join("\n")}\n`;
}

export function parseCorpus(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const [name, format, hex, unaligned, group, status, expectedPositions, expectedFrame] = line.split("\t");
    rows.push({
      name,
      format,
      hex,
      unaligned: Number(unaligned) || 0,
      group,
      status,
      expectedPositions: expectedPositions ?? "",
      expectedFrame: expectedFrame ?? "",
    });
  }
  return rows;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!process.argv.includes("--write")) {
    console.error("usage: node scripts/spikes/binary_conformance_corpus.js --write");
    process.exit(1);
  }
  const vectors = buildConformanceVectors();
  const text = serializeCorpus(vectors);
  mkdirSync(dirname(CORPUS_PATH), { recursive: true });
  writeFileSync(CORPUS_PATH, text);
  const fuzz = vectors.filter((v) => v.group === "fuzz").length;
  console.log(`wrote ${CORPUS_PATH}: ${vectors.length} vectors (${fuzz} fuzz)`);
}
