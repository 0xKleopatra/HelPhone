/**
 * Bounded telemetry receiver.
 *
 * The OTLP exporter used to queue spans in memory with no backpressure. This
 * receiver makes the bound explicit:
 *  - maxQueueSize entries, priority-aware drop-oldest (heartbeat → normal →
 *    critical);
 *  - export failure marks the collector unhealthy and returns Retry-After;
 *  - every drop is reason-coded, and the snapshot is exposed on /metrics.
 */

import { createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { redactObject } from './lib/redact.js';
import {
  FILE_IDENTIFIER,
  MAX_FRAME_BYTES,
  MAX_OBJECTS_PER_FRAME,
  SCHEMA_VERSION,
  encodeTelemetryFrame,
  verifyFrame,
} from '../src/lib/telemetryFrame.js';

const PRIORITY_RANK = { heartbeat: 1, normal: 2, critical: 3 };
const PLAINTEXT_COORD_KEYS = new Set([
  'lat',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'dispatch.lat',
  'dispatch.lng',
]);

function hasPlaintextCoords(span) {
  if (!span || typeof span !== 'object') return false;
  if (span.location && typeof span.location === 'object') {
    const loc = span.location;
    if (loc.lat !== undefined || loc.lng !== undefined || loc.latitude !== undefined || loc.longitude !== undefined) {
      return true;
    }
  }
  const checkMap = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    for (const [k, v] of Object.entries(obj)) {
      if (PLAINTEXT_COORD_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null) return true;
    }
    return false;
  };
  return checkMap(span.attributes) || checkMap(span.data);
}

function verifyIngestChecksum(span) {
  const expected = span.checksum ?? span.attributes?.['helphone.checksum'];
  if (expected === undefined) return true;
  if (typeof expected !== 'string' || !expected) return false;
  const payloadSource = span.payload ?? (span.checksum !== undefined ? { ...span, checksum: undefined } : span.attributes);
  const digest = createHash('sha256').update(JSON.stringify(payloadSource)).digest('hex');
  return digest === expected;
}

function priorityOf(span) {
  const value = span?.priority;
  return PRIORITY_RANK[value] ? value : 'normal';
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Flatten an OTLP/HTTP JSON payload into the receiver's internal span shape.
 * Accepts both raw `{ spans: [...] }` and OTLP `{ resourceSpans: [...] }`.
 */
export function normalizeSpans(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.spans)) {
    return body.spans.map(normalizeSpan).filter(Boolean);
  }
  const out = [];
  for (const resource of asArray(body.resourceSpans)) {
    for (const scope of asArray(resource?.scopeSpans)) {
      for (const span of asArray(scope?.spans)) {
        const normalized = normalizeSpan(span);
        if (normalized) out.push(normalized);
      }
    }
  }
  return out;
}

function normalizeSpan(span) {
  if (!span || typeof span !== 'object') return null;
  const attributes = Array.isArray(span.attributes)
    ? Object.fromEntries(
        span.attributes
          .filter((attribute) => attribute && typeof attribute.key === 'string')
          .map((attribute) => {
            const value = attribute.value || {};
            return [
              attribute.key,
              value.stringValue ??
                value.doubleValue ??
                value.intValue ??
                value.boolValue ??
                null,
            ];
          }),
      )
    : span.attributes || {};
  return {
    name: String(span.name || 'unknown'),
    priority: priorityOf({ priority: attributes['helphone.priority'] ?? span.priority }),
    kind: String(attributes['helphone.kind'] ?? span.kind ?? 'unknown'),
    ts: Number(span.ts ?? span.startTimeUnixNano / 1e6) || Date.now(),
    attributes,
  };
}

export class TelemetryReceiver {
  constructor(options = {}) {
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? 1_000));
    this.maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? 100));
    this.flushIntervalMs = Math.max(50, Math.floor(options.flushIntervalMs ?? 1_000));
    this.retryAfterMs = Math.max(100, Math.floor(options.retryAfterMs ?? 2_000));
    this.exporter = options.exporter ?? null;
    this.now = options.now ?? (() => Date.now());

    this.queue = [];
    this.received = 0;
    this.admitted = 0;
    this.rejected = 0;
    this.evicted = 0;
    this.exported = 0;
    this.exportFailed = 0;
    this.dropped = 0;
    this.decoderCounts = { wasm: 0, js: 0 };
    this.fallbackCount = 0;
    this.schemaVersionFailures = 0;
    this.failuresByDecoder = { wasm: 0, js: 0 };
    this.lastIdentity = null;
    this.droppedReasons = {
      overflow_heartbeat: 0,
      overflow_normal: 0,
      overflow_critical: 0,
      export_fail: 0,
      invalid: 0,
    };
    this.healthy = Boolean(this.exporter);
    this.lastError = null;
    this.lastExportAt = null;
    this.unhealthyUntil = 0;
    this.timer = null;
    this.flushing = false;
  }

  /**
   * @returns {{accepted:number,dropped:number,status:number,retryAfter:number|null}}
   */
  ingest(spans) {
    const incoming = asArray(spans).filter(Boolean);
    if (incoming.length === 0) {
      return { accepted: 0, dropped: 0, status: 202, retryAfter: null };
    }

    this.received += incoming.length;
    let accepted = 0;
    let rejected = 0;
    for (const span of incoming) {
      if (span && typeof span === 'object') this.recordDecoderTelemetry(span);
      if (!span || typeof span.name !== 'string' || hasPlaintextCoords(span) || !verifyIngestChecksum(span)) {
        this.droppedReasons.invalid++;
        this.dropped++;
        this.rejected++;
        rejected++;
        continue;
      }
      const sanitizedSpan = span.attributes
        ? { ...span, attributes: redactObject(span.attributes) }
        : span;
      if (!this.admit(sanitizedSpan)) {
        rejected++;
      } else {
        accepted++;
      }
    }

    const now = this.now();
    let status = 202;
    let retryAfter = null;

    if (!this.healthy || now < this.unhealthyUntil) {
      status = 503;
      retryAfter = Math.max(1, Math.ceil((this.unhealthyUntil - now) / 1_000)) || 1;
    } else if (this.queue.length >= Math.floor(this.maxQueueSize * 0.9)) {
      status = 429;
      retryAfter = 1;
    }

    return { accepted, dropped: rejected, status, retryAfter };
  }

  /**
   * Decoder identity and WASM->JS trap fallback reporting from the telemetry
   * worker. Keeps counted batches and failures split by decoder so dashboards
   * can separate WASM failures from ordinary JS parse failures.
   */
  recordDecoderTelemetry(span) {
    const attributes = span?.attributes && typeof span.attributes === 'object' ? span.attributes : {};
    const rawDecoder = attributes['helphone.decoder'] ?? span.decoder;
    const decoder = rawDecoder === 'wasm' ? 'wasm' : rawDecoder === 'js' ? 'js' : null;
    const errorClass = attributes['helphone.errorClass'] ?? span.errorClass ?? null;
    const schemaVersion = attributes['helphone.schemaVersion'] ?? span.schemaVersion ?? null;
    const wasmHash = attributes['helphone.wasmHash'] ?? span.wasmHash ?? null;
    if (decoder) {
      this.decoderCounts[decoder] = (this.decoderCounts[decoder] || 0) + 1;
      this.lastIdentity = { decoder, schemaVersion, wasmHash };
      inc('helphone_telemetry_decoder_spans_total', { decoder }, 1);
    }
    if (errorClass) {
      const failureClass = String(errorClass);
      if (failureClass === 'WasmTrapFallback') {
        this.fallbackCount++;
        // The fallback error is a WASM trap, even though JS completed decode.
        this.failuresByDecoder.wasm++;
        inc('helphone_telemetry_fallbacks_total', {
          from: 'wasm',
          to: 'js',
          schema_version: schemaVersion == null ? 'unknown' : String(schemaVersion),
        });
        inc('helphone_telemetry_failures_total', { decoder: 'wasm', error_class: failureClass });
      } else {
        const failureDecoder = decoder === 'wasm' ? 'wasm' : 'js';
        this.failuresByDecoder[failureDecoder]++;
        if (failureClass === 'SchemaVersionError') {
          this.schemaVersionFailures++;
          inc('helphone_telemetry_schema_version_failures_total', {
            decoder: failureDecoder,
            expected: attributes['helphone.expected'] != null ? String(attributes['helphone.expected']) : 'unknown',
            got: attributes['helphone.got'] != null ? String(attributes['helphone.got']) : (schemaVersion == null ? 'unknown' : String(schemaVersion)),
          });
        }
        inc('helphone_telemetry_failures_total', { decoder: failureDecoder, error_class: failureClass });
      }
    }
  }

  admit(span) {
    if (this.queue.length < this.maxQueueSize) {
      this.queue.push(span);
      this.admitted++;
      return true;
    }

    // Find the lowest-priority victim. Never drop a critical span while a
    // heartbeat or normal span remains.
    const victimIndex = this.findVictimIndex();
    if (victimIndex === -1) {
      // Queue is all critical and full: reject the incoming lower/equal span.
      const priority = priorityOf(span);
      this.droppedReasons[`overflow_${priority}`]++;
      this.dropped++;
      this.rejected++;
      return false;
    }

    const victim = this.queue[victimIndex];
    const victimPriority = priorityOf(victim);
    const incomingPriority = priorityOf(span);
    if (PRIORITY_RANK[incomingPriority] < PRIORITY_RANK[victimPriority]) {
      this.droppedReasons[`overflow_${incomingPriority}`]++;
      this.dropped++;
      this.rejected++;
      return false;
    }

    this.queue.splice(victimIndex, 1);
    this.droppedReasons[`overflow_${victimPriority}`]++;
    this.dropped++;
    this.evicted++;
    this.queue.push(span);
    this.admitted++;
    return true;
  }

  findVictimIndex() {
    for (const priority of ['heartbeat', 'normal', 'critical']) {
      const index = this.queue.findIndex((span) => priorityOf(span) === priority);
      if (index !== -1) return index;
    }
    return -1;
  }

  async flush() {
    if (this.flushing) return { status: 'in_flight', count: 0 };
    if (this.queue.length === 0) return { status: 'empty', count: 0 };
    if (!this.exporter) {
      this.markUnhealthy('no exporter configured');
      return { status: 'failed', count: 0, error: this.lastError };
    }

    this.flushing = true;
    const batch = this.queue.splice(0, this.maxBatchSize);
    try {
      await this.exporter.export(batch);
      this.exported += batch.length;
      this.healthy = true;
      this.unhealthyUntil = 0;
      this.lastError = null;
      this.lastExportAt = this.now();
      return { status: 'exported', count: batch.length };
    } catch (error) {
      this.exportFailed += batch.length;
      this.dropped += batch.length;
      this.droppedReasons.export_fail += batch.length;
      this.markUnhealthy(String(error?.message || error), error?.retryAfterMs);
      return { status: 'failed', count: batch.length, error: this.lastError };
    } finally {
      this.flushing = false;
    }
  }

  markUnhealthy(message, retryAfterMs = this.retryAfterMs) {
    this.healthy = false;
    this.lastError = message;
    this.unhealthyUntil = this.now() + Math.max(100, retryAfterMs);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.flush().catch(() => {});
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot() {
    return {
      maxQueueSize: this.maxQueueSize,
      maxBatchSize: this.maxBatchSize,
      queueDepth: this.queue.length,
      occupancy: this.queue.length / this.maxQueueSize,
      received: this.received,
      admitted: this.admitted,
      rejected: this.rejected,
      evicted: this.evicted,
      exported: this.exported,
      exportFailed: this.exportFailed,
      dropped: this.dropped,
      decoderCounts: { ...this.decoderCounts },
      fallbackCount: this.fallbackCount,
      schemaVersionFailures: this.schemaVersionFailures,
      failuresByDecoder: { ...this.failuresByDecoder },
      lastIdentity: this.lastIdentity ? { ...this.lastIdentity } : null,
      droppedReasons: { ...this.droppedReasons },
      conservation: {
        receivedOk: this.received === this.admitted + this.rejected,
        admittedOk:
          this.admitted === this.exported + this.exportFailed + this.evicted + this.queue.length,
        ok:
          this.received === this.admitted + this.rejected &&
          this.admitted === this.exported + this.exportFailed + this.evicted + this.queue.length,
      },
      healthy: this.healthy,
      lastError: this.lastError,
      lastExportAt: this.lastExportAt,
      retryAfterMs: Math.max(0, this.unhealthyUntil - this.now()),
    };
  }
}

/** OTLP/HTTP exporter with a hard timeout. */
export function createOtlpExporter(options = {}) {
  const {
    endpoint = 'http://localhost:4318/v1/traces',
    fetchImpl = globalThis.fetch,
    timeoutMs = 5_000,
    headers = {},
  } = options;

  return {
    async export(spans) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ spans }),
          signal: controller?.signal,
        });
        if (!response.ok) {
          const retryAfter = Number(response.headers?.get?.('retry-after'));
          const error = new Error(`OTLP collector responded ${response.status}`);
          error.retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1_000 : undefined;
          throw error;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export default TelemetryReceiver;

import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { scrubText } from "./lib/redact.js";
import { publishFlagSnapshot } from "./lib/redisPubSub.js";
import { createOtelSampler, createTailSamplingExporter } from "./lib/otelSamplingEngine.js";

let sdk;
let samplingEngine;

/** Register the quota engine so /metrics can expose its drop counters. */
export function registerSamplingEngine(engine) {
  samplingEngine = engine;
}

export function initializeTelemetry({ samplingEngine: engine } = {}) {
  if (sdk) return;
  if (engine) registerSamplingEngine(engine);
  const configuredEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const endpoint = configuredEndpoint
    ? configuredEndpoint.endsWith("/v1/traces")
      ? configuredEndpoint
      : `${configuredEndpoint.replace(/\/$/, "")}/v1/traces`
    : undefined;

  // #759: the SDK sampler only suppresses noise. Every other span is recorded
  // and the tail exporter makes the final quota/priority decision, so an error
  // or P0 dispatch discovered late is never lost to quota exhaustion.
  const sampler = engine ? createOtelSampler(engine) : undefined;
  const exporter = endpoint
    ? new OTLPTraceExporter({ url: endpoint })
    : null;
  const traceExporter = engine
    ? createTailSamplingExporter(engine, exporter)
    : (exporter || undefined);

  sdk = new NodeSDK({
    instrumentations: [getNodeAutoInstrumentations()],
    ...(sampler ? { sampler } : {}),
    ...(traceExporter ? { traceExporter } : {}),
  });
  sdk.start();
}

export function traceIdFromRequest(req) {
  const traceparent = req.get?.("traceparent") || req.headers?.traceparent;
  const match = typeof traceparent === "string" &&
    traceparent.match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i);
  return match && !/^0+$/.test(match[1]) ? match[1].toLowerCase() : null;
}

export function telemetryErrorHandler(req, res) {
  const traceId = traceIdFromRequest(req);
  const { message, componentStack, clientTs } = req.body || {};
  const receivedAt = Date.now();
  console.error(JSON.stringify({
    event: "client_error",
    traceId,
    message: typeof message === "string" ? scrubText(message.slice(0, 500)) : "Unknown client error",
    componentStack: typeof componentStack === "string" ? scrubText(componentStack.slice(0, 2000)) : undefined,
    // Event time (client clock) vs ingest time (server clock), kept apart for the incident tape (#794).
    clientTs: Number.isFinite(clientTs) ? clientTs : undefined,
    ingestDelayMs: Number.isFinite(clientTs) ? receivedAt - clientTs : undefined,
    timestamp: new Date(receivedAt).toISOString(),
  }));
  res.status(202).json({ accepted: true, traceId });
}

export async function shutdownTelemetry() {
  if (!sdk) return;
  await sdk.shutdown();
  sdk = undefined;
}

// ════════════════════════════════════════════════════════════════════════════
// Shared histogram buckets: one `le` set for RUM, synthetic and server-link
// timings, read from perf-budget.json so p95s are directly comparable (#795,
// #796). Falls back to sane defaults if the file is missing in a deploy.
// ════════════════════════════════════════════════════════════════════════════


const here = dirname(fileURLToPath(import.meta.url));

function loadBudget() {
  try {
    return JSON.parse(readFileSync(join(here, "..", "perf-budget.json"), "utf8"));
  } catch {
    return {};
  }
}

export const perfBudget = loadBudget();
export const BUDGET_BUCKETS = Array.isArray(perfBudget.histogramBucketsSeconds)
  ? perfBudget.histogramBucketsSeconds
  : [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

const MAX_SERIES = 2000; // cardinality cap across all telemetry families
const histograms = new Map();
const counters = new Map();
const gauges = new Map();

function seriesKey(name, labels) {
  return `${name}\0${Object.entries(labels).sort().map(([k, v]) => `${k}=${v}`).join("\0")}`;
}

function totalSeries() {
  return histograms.size + counters.size + gauges.size;
}

export function observeBudgeted(name, labels, seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const key = seriesKey(name, labels);
  let h = histograms.get(key);
  if (!h) {
    if (totalSeries() >= MAX_SERIES) return;
    h = { name, labels, count: 0, sum: 0, buckets: Array(BUDGET_BUCKETS.length).fill(0) };
    histograms.set(key, h);
  }
  h.count += 1;
  h.sum += seconds;
  const i = BUDGET_BUCKETS.findIndex((b) => seconds <= b);
  if (i >= 0) h.buckets[i] += 1;
}

function inc(name, labels, by = 1) {
  const key = seriesKey(name, labels);
  const c = counters.get(key);
  if (c) c.value += by;
  else if (totalSeries() < MAX_SERIES) counters.set(key, { name, labels, value: by });
}

function setGauge(name, labels, value) {
  const key = seriesKey(name, labels);
  if (gauges.has(key) || totalSeries() < MAX_SERIES) gauges.set(key, { name, labels, value });
}

/**
 * Per-link server timer (#795): ws.queue, pg.pool.wait, redis.publish,
 * parser.decode, indexer.lag. Uses budget-aligned buckets so a breach of
 * perf-budget.json `links` is visible as a bucket boundary.
 */
export function observeLink(link, seconds) {
  observeBudgeted("helphone_link_duration_seconds", { link }, seconds);
}

export async function timeLink(link, fn) {
  const started = process.hrtime.bigint();
  try {
    return await fn();
  } finally {
    observeLink(link, Number(process.hrtime.bigint() - started) / 1e9);
  }
}

/** Indexer lag gauge (ledger close → history visible), seconds. */
export function setIndexerLag(seconds) {
  if (Number.isFinite(seconds) && seconds >= 0) {
    setGauge("helphone_indexer_lag_seconds", {}, seconds);
    observeLink("indexer.lag", seconds);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Kill-switch store + server-side enforcement (#797)
// ════════════════════════════════════════════════════════════════════════════

let flagState = { version: "1", kills: {}, issuedAt: Date.now() };
/** version → issuedAt, for time-to-effect. Capped to the last 20 versions. */
const flagIssued = new Map([[flagState.version, flagState.issuedAt]]);
/** Which version first killed each switch (for quarantine of stale envelopes). */
const killedAt = new Map();

export function currentFlags() {
  return { version: flagState.version, kills: { ...flagState.kills } };
}

export async function setKillSwitches(kills) {
  const next = String(Number(flagState.version) + 1);
  const merged = { ...flagState.kills, ...kills };
  for (const [key, enabled] of Object.entries(kills)) {
    if (enabled === false && flagState.kills[key] !== false) killedAt.set(key, next);
    if (enabled === true) killedAt.delete(key);
  }
  flagState = { version: next, kills: merged, issuedAt: Date.now() };
  flagIssued.set(next, flagState.issuedAt);
  while (flagIssued.size > 20) flagIssued.delete(flagIssued.keys().next().value);
  await publishFlagSnapshot({ version: next, kills: merged }).catch((err) =>
    console.error("[flags] publish failed, clients will converge via poll:", err.message));
  return currentFlags();
}

function clientFlagVersion(req) {
  const header = req.get?.("x-helphone-flag-version") ?? req.headers?.["x-helphone-flag-version"];
  const body = req.body?.dims?.flagVersion ?? req.body?.flagVersion;
  const v = header ?? body;
  return typeof v === "string" && /^\d{1,15}$/.test(v) ? v : null;
}

const COHORT_RE = /^[a-z0-9_-]{1,32}$/i;

/** Records which flag version a client reports and how long adoption took. */
function recordAdoption(req) {
  const version = clientFlagVersion(req);
  if (!version) return;
  const raw = req.body?.dims?.cohort;
  const cohort = typeof raw === "string" && COHORT_RE.test(raw) ? raw : "unknown";
  inc("helphone_flag_version_reports_total", { version, cohort });
  const issued = flagIssued.get(version);
  if (issued && version === flagState.version) observeBudgeted("helphone_flag_time_to_effect_seconds", { cohort }, (Date.now() - issued) / 1000);
}

/**
 * Enforces a kill-switch server-side so a client kill is never merely
 * advisory. Killed → 503 with Retry-After. A request stamped with a flag
 * version older than the kill is quarantined (409), not executed, so offline
 * drafts composed before the kill can be reviewed rather than silently run.
 */
export function enforceKillSwitch(key) {
  return (req, res, next) => {
    recordAdoption(req);
    if (flagState.kills[key] !== false) return next();
    const version = clientFlagVersion(req);
    const killVersion = killedAt.get(key);
    inc("helphone_kill_switch_rejections_total", { key });
    if (version && killVersion && Number(version) < Number(killVersion)) {
      return res.status(409).json({ error: "quarantined", killSwitch: key, flagVersion: version, killVersion });
    }
    res.set("Retry-After", "60");
    return res.status(503).json({ error: "kill_switch_active", killSwitch: key, flagVersion: flagState.version });
  };
}

export function flagsHandler(req, res) {
  recordAdoption(req);
  res.set("Cache-Control", "no-store").json(currentFlags());
}

const killBody = z.record(z.string().regex(/^[a-zA-Z][\w.]{0,63}$/), z.boolean()).refine((o) => Object.keys(o).length <= 64);

export async function setFlagsHandler(req, res) {
  const parsed = killBody.safeParse(req.body?.kills);
  if (!parsed.success) return res.status(400).json({ error: "invalid kills" });
  res.json(await setKillSwitches(parsed.data));
}

// ════════════════════════════════════════════════════════════════════════════
// Forensic envelope ingest (#793)
// ════════════════════════════════════════════════════════════════════════════

const FORENSIC_MAX_BYTES = 64 * 1024;
const FORENSIC_SIGNALS = [
  "ts", "jsHeapUsed", "jsHeapLimit", "workerQueueDepth", "workerPendingBytes", "workerHeartbeatAgeMs",
  "yjsBytes", "mapboxTiles", "mapboxStyleBytes", "ringBytes", "wasmBytes", "wasmGrowEvents",
  "parserAllocBytes", "storageUsage", "storageQuota",
];
const cell = z.number().finite().nonnegative().nullable();
const hintList = z.array(z.tuple([z.string().max(40).regex(/^[\w.:-]*$/), z.number().int().nonnegative()])).max(5);

export const forensicEnvelopeSchema = z.object({
  schema: z.literal("helphone.forensics/1"),
  reason: z.enum(["manual", "heartbeat_stall", "heap_near_limit", "storage_near_quota", "crash"]),
  ts: z.number().int().positive(),
  ua: z.enum(["chromium", "firefox", "webkit", "other"]),
  signals: z.array(z.string()).refine((s) => s.length === FORENSIC_SIGNALS.length && s.every((v, i) => v === FORENSIC_SIGNALS[i]), "unknown signal layout"),
  census: z.array(z.array(cell).length(FORENSIC_SIGNALS.length)).max(50),
  breakdown: z.record(z.enum(FORENSIC_SIGNALS), z.number().finite().nonnegative()),
  hints: z.object({ yjsTopMaps: hintList.optional(), mapboxTopSources: hintList.optional() }).strict(),
}).strict();

export function forensicIngestHandler(req, res) {
  const size = Number(req.get?.("content-length") ?? 0) || Buffer.byteLength(JSON.stringify(req.body ?? {}));
  if (size > FORENSIC_MAX_BYTES) return res.status(413).json({ error: "envelope too large" });
  const parsed = forensicEnvelopeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid envelope", issues: parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")) });
  const env = parsed.data;
  inc("helphone_forensic_envelopes_total", { reason: env.reason, ua: env.ua });
  for (const [subsystem, bytes] of Object.entries(env.breakdown)) {
    setGauge("helphone_forensic_subsystem_bytes", { subsystem, ua: env.ua }, bytes);
  }
  console.log(JSON.stringify({ event: "heap_forensics", traceId: traceIdFromRequest(req), ...env }));
  res.status(202).json({ accepted: true });
}

// ════════════════════════════════════════════════════════════════════════════
// RUM vs synthetic dual ingest + divergence (#796)
// ════════════════════════════════════════════════════════════════════════════

const label = (max, re = /^[\w./:-]*$/) => z.string().max(max).regex(re);
const rumDims = z.object({
  route: label(80),
  cohort: label(32),
  deviceClass: z.enum(["low", "mid", "high"]),
  networkClass: z.enum(["offline", "slow-2g", "2g", "3g", "4g", "unknown"]),
  flagVersion: z.string().regex(/^\d{1,15}$/),
  synthetic: z.boolean(),
  runId: label(64).optional(),
  commitSha: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
});
const rumBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("timing"), step: label(40), seconds: z.number().finite().nonnegative().max(600), dims: rumDims }),
  z.object({ kind: z.literal("gap"), droppedSamples: z.number().int().nonnegative().max(1e6), offlineSeconds: z.number().int().nonnegative().max(30 * 86400), dims: rumDims }),
]);

export function rumIngestHandler(req, res) {
  const parsed = rumBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid rum sample" });
  const body = parsed.data;
  recordAdoption(req);
  const source = body.dims.synthetic ? "synthetic" : "rum";
  // commitSha/runId stay in logs, not labels: they would explode cardinality.
  const labels = { source, route: body.dims.route, step: body.kind === "timing" ? body.step : "gap", cohort: body.dims.cohort, device: body.dims.deviceClass, network: body.dims.networkClass };
  if (body.kind === "timing") {
    observeBudgeted("helphone_user_step_seconds", labels, body.seconds);
  } else {
    inc("helphone_rum_dropped_samples_total", { route: body.dims.route, cohort: body.dims.cohort }, body.droppedSamples);
    inc("helphone_rum_offline_seconds_total", { route: body.dims.route, cohort: body.dims.cohort }, body.offlineSeconds);
  }
  if (body.dims.synthetic) console.log(JSON.stringify({ event: "synthetic_sample", runId: body.dims.runId, commitSha: body.dims.commitSha, route: body.dims.route, step: labels.step }));
  res.status(202).json({ accepted: true });
}

function quantile(h, q) {
  if (!h || h.count === 0) return null;
  const target = h.count * q;
  let cumulative = 0;
  for (let i = 0; i < BUDGET_BUCKETS.length; i++) {
    cumulative += h.buckets[i];
    if (cumulative >= target) return BUDGET_BUCKETS[i];
  }
  return Infinity;
}

/**
 * Missing-RUM correction: received samples / (received + reported dropped).
 * Lower bound only — sessions that never reconnect report nothing.
 */
export function rumCoverage(route, cohort) {
  let received = 0;
  for (const h of histograms.values()) {
    if (h.name === "helphone_user_step_seconds" && h.labels.source === "rum" && h.labels.route === route && h.labels.cohort === cohort) received += h.count;
  }
  const dropped = counters.get(seriesKey("helphone_rum_dropped_samples_total", { route, cohort }))?.value ?? 0;
  return received + dropped === 0 ? null : received / (received + dropped);
}

/**
 * Paging rule (authority matrix, docs/telemetry-architecture.md):
 *   RUM red                     → page (regardless of synthetic)
 *   synthetic red, RUM green    → ticket
 *   synthetic red, no RUM data  → page (zero-coverage exception)
 *   otherwise                   → ok
 */
export function decideAlert({ rumP95, syntheticP95, budgetSeconds, rumCount, minRumSamples = 20 }) {
  const rumRed = rumCount >= minRumSamples && rumP95 != null && rumP95 > budgetSeconds;
  const synthRed = syntheticP95 != null && syntheticP95 > budgetSeconds;
  if (rumRed) return "page";
  if (synthRed && rumCount < minRumSamples) return "page";
  if (synthRed) return "ticket";
  return "ok";
}

export function divergence(route, step, cohort, budgetSeconds) {
  const pick = (source) => {
    const merged = { count: 0, buckets: Array(BUDGET_BUCKETS.length).fill(0) };
    for (const h of histograms.values()) {
      const l = h.labels;
      if (h.name !== "helphone_user_step_seconds" || l.source !== source || l.route !== route || l.step !== step || l.cohort !== cohort) continue;
      merged.count += h.count;
      h.buckets.forEach((n, i) => (merged.buckets[i] += n));
    }
    return merged;
  };
  const rum = pick("rum");
  const synthetic = pick("synthetic");
  const rumP95 = quantile(rum, 0.95);
  const syntheticP95 = quantile(synthetic, 0.95);
  return {
    route, step, cohort, budgetSeconds,
    rumP95, syntheticP95,
    deltaSeconds: rumP95 != null && syntheticP95 != null ? rumP95 - syntheticP95 : null,
    rumCount: rum.count,
    coverage: rumCoverage(route, cohort),
    decision: decideAlert({ rumP95, syntheticP95, budgetSeconds, rumCount: rum.count }),
  };
}

export function divergenceHandler(req, res) {
  const { route = "/help", step = "tapToConfirm", cohort = "default" } = req.query ?? {};
  const budget = Number(req.query?.budget) || (perfBudget.endToEnd?.tapToConfirm?.p75Ms ?? 2500) / 1000;
  res.json(divergence(String(route), String(step), String(cohort), budget));
}

// ── Exposition ───────────────────────────────────────────────────────────────

function fmtLabels(labels) {
  const e = Object.entries(labels);
  return e.length ? `{${e.map(([k, v]) => `${k}="${String(v).replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"')}"`).join(",")}}` : "";
}

/** #759: sampling/quota drop counters in Prometheus text format. */
export function renderSamplingMetrics() {
  if (!samplingEngine) return "";
  const metrics = samplingEngine.getMetrics();
  const lines = [];
  const head = (name, type, helpText) => lines.push(
    `# HELP ${name} ${helpText}`,
    `# TYPE ${name} ${type}`,
  );

  head("helphone_otel_spans_dropped_total", "counter", "Spans shed by the sampling engine, by head-stage reason.");
  for (const [reason, value] of Object.entries(metrics.byReason)) {
    lines.push(`helphone_otel_spans_dropped_total{stage="head",reason="${reason}"} ${value}`);
  }
  head("helphone_otel_spans_exported_total", "counter", "Spans selected for export by the sampling engine.");
  lines.push(`helphone_otel_spans_exported_total ${metrics.exportedTotal}`);
  head("helphone_otel_spans_final_kept_total", "counter", "Spans kept after tail-stage evaluation.");
  lines.push(`helphone_otel_spans_final_kept_total ${metrics.finalKept}`);
  head("helphone_otel_spans_final_dropped_total", "counter", "Spans dropped after tail-stage evaluation.");
  lines.push(`helphone_otel_spans_final_dropped_total ${metrics.finalDropped}`);
  head("helphone_otel_spans_rescued_total", "counter", "Priority spans saved by tail sampling after a head-stage shed.");
  lines.push(`helphone_otel_spans_rescued_total ${metrics.rescued}`);

  head("helphone_otel_tenant_quota_exhausted_total", "counter", "Non-priority spans shed after a tenant quota was exhausted.");
  const tenants = Object.entries(metrics.byTenant).sort((a, b) => b[1] - a[1]);
  for (const [tenant, value] of tenants.slice(0, 20)) {
    lines.push(`helphone_otel_tenant_quota_exhausted_total{tenant="${tenant}"} ${value}`);
  }
  if (tenants.length > 20) {
    lines.push(`helphone_otel_tenant_quota_exhausted_total{tenant="other"} ${tenants.slice(20).reduce((sum, [, v]) => sum + v, 0)}`);
  }
  head("helphone_otel_exporter_circuit_active", "gauge", "1 while the OTLP exporter backoff circuit is tripped.");
  lines.push(`helphone_otel_exporter_circuit_active ${metrics.circuitActive ? 1 : 0}`);
  return `${lines.join("\n")}\n`;
}

/** Prometheus text for every telemetry family above; appended to /metrics. */
export function renderTelemetryMetrics() {
  const lines = [];
  const typed = new Set();
  const head = (name, type, help) => {
    if (typed.has(name)) return;
    typed.add(name);
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  };
  for (const c of counters.values()) {
    head(c.name, "counter", "HelPhone telemetry counter.");
    lines.push(`${c.name}${fmtLabels(c.labels)} ${c.value}`);
  }
  for (const g of gauges.values()) {
    head(g.name, "gauge", "HelPhone telemetry gauge.");
    lines.push(`${g.name}${fmtLabels(g.labels)} ${g.value}`);
  }
  for (const h of histograms.values()) {
    head(h.name, "histogram", "Budget-aligned duration in seconds (buckets from perf-budget.json).");
    let cumulative = 0;
    BUDGET_BUCKETS.forEach((b, i) => {
      cumulative += h.buckets[i];
      lines.push(`${h.name}_bucket${fmtLabels({ ...h.labels, le: b })} ${cumulative}`);
    });
    lines.push(`${h.name}_bucket${fmtLabels({ ...h.labels, le: "+Inf" })} ${h.count}`);
    lines.push(`${h.name}_sum${fmtLabels(h.labels)} ${h.sum}`, `${h.name}_count${fmtLabels(h.labels)} ${h.count}`);
  }
  setGauge("helphone_flag_current_version", {}, Number(flagState.version));
  const sampling = renderSamplingMetrics();
  const body = lines.length ? `${lines.join("\n")}\n` : "";
  return `${body}${sampling}`;
}

export function resetTelemetryMetrics() {
  histograms.clear();
  counters.clear();
  gauges.clear();
}

// ---------------------------------------------------------------------------
// Binary map-frame encoder / WS relay (ADR-014 follow-up 2, this PR).
// Sits alongside the OTLP receiver above; neither depends on the other.
// ---------------------------------------------------------------------------

export const TELEMETRY_WS_PATH = '/api/events/frame-stream';

export const TELEMETRY_BUDGETS = Object.freeze({
  maxObjectsPerFrame: MAX_OBJECTS_PER_FRAME,
  maxFrameBytes: MAX_FRAME_BYTES,
  maxFramesPerSecond: 30,
  maxClients: 200,
});

/** Budgeted HPTL frame encoder. RangeError is always a dropped frame. */
export function createFrameEncoder({ now = () => Date.now(), budgets = TELEMETRY_BUDGETS } = {}) {
  let seq = 0;
  let windowStart = now();
  let framesInWindow = 0;
  let dropped = 0;
  let encoded = 0;
  let bytes = 0;
  let rangeErrors = 0;

  return {
    encode(objects, meta = {}) {
      if (!Array.isArray(objects) || objects.length > budgets.maxObjectsPerFrame) {
        dropped++;
        return null;
      }
      const current = now();
      if (current - windowStart >= 1000) {
        windowStart = current;
        framesInWindow = 0;
      }
      if (framesInWindow >= budgets.maxFramesPerSecond) {
        dropped++;
        return null;
      }
      try {
        const frame = encodeTelemetryFrame(objects, {
          tsSec: Math.floor(current / 1000),
          seq: seq++,
          ...meta,
        });
        if (frame.byteLength > budgets.maxFrameBytes) {
          dropped++;
          return null;
        }
        framesInWindow++;
        encoded++;
        bytes += frame.byteLength;
        return frame;
      } catch (err) {
        if (err instanceof RangeError) {
          rangeErrors++;
          dropped++;
          return null;
        }
        throw err;
      }
    },
    stats() {
      return {
        encoded,
        dropped,
        rangeErrors,
        bytes,
        framesPerSecondBudget: budgets.maxFramesPerSecond,
        maxObjectsPerFrame: budgets.maxObjectsPerFrame,
        maxFrameBytes: budgets.maxFrameBytes,
        identifier: FILE_IDENTIFIER,
        schemaVersion: SCHEMA_VERSION,
      };
    },
  };
}

/** Ingest gate: never throws, so a bad frame can simply be dropped. */
export function verifyIngest(input, budgets = TELEMETRY_BUDGETS) {
  return verifyFrame(input, { maxFrameBytes: budgets.maxFrameBytes });
}

/** Attach the binary frame stream to an existing HTTP server. */
export function attachTelemetryWebSocket(server, { budgets = TELEMETRY_BUDGETS, logger = console } = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    path: TELEMETRY_WS_PATH,
    maxPayload: budgets.maxFrameBytes,
  });

  const onUpgrade = (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url || '', 'http://localhost').pathname;
    } catch {
      return;
    }
    if (pathname !== TELEMETRY_WS_PATH) return;
    if (wss.clients.size >= budgets.maxClients) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.binaryType = 'arraybuffer';
      wss.emit('connection', ws, request);
    });
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws) => {
    ws.binaryType = 'arraybuffer';
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const result = verifyIngest(data, budgets);
      if (!result.ok) {
        logger.warn?.('[telemetry] dropped malformed ingest frame:', result.error);
        return;
      }
      for (const peer of wss.clients) {
        if (peer !== ws && peer.readyState === 1) peer.send(data, { binary: true });
      }
    });
    ws.on('error', () => {});
  });

  return {
    wss,
    path: TELEMETRY_WS_PATH,
    broadcast(frame) {
      const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
      const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (const client of wss.clients) {
        if (client.readyState === 1) client.send(payload, { binary: true });
      }
    },
    clientCount: () => wss.clients.size,
    close() {
      server.off('upgrade', onUpgrade);
      for (const client of wss.clients) client.close();
      return new Promise((resolve) => wss.close(resolve));
    },
  };
}
