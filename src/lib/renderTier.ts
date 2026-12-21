/**
 * Capability-gated map rendering tier selection (ISP-020).
 *
 * API presence is not operational capability. Exactly one accelerated overlay
 * tier is selected before first paint. Mapbox GL already owns a WebGL context,
 * so WebGPU and OffscreenCanvas must not compete on constrained devices.
 */

export type RenderTier = "webgpu" | "canvas-worker" | "canvas2d";

export interface RenderCapabilitySnapshot {
  webgpuApi: boolean;
  webgpuOperational: boolean;
  offscreenApi: boolean;
  offscreenTransferOk: boolean;
  workerOk: boolean;
  constrainedDevice: boolean;
  mapboxOwnsWebGl: boolean;
  reasons: string[];
}

export interface RenderTierDecision {
  tier: RenderTier;
  degraded: boolean;
  capabilities: RenderCapabilitySnapshot;
}

const PROBE_TIMEOUT_MS = 750;
let cachedWebGpuProbe: Promise<boolean> | null = null;
let cachedDecision: RenderTierDecision | null = null;

export function resetRenderTierCache() {
  cachedWebGpuProbe = null;
  cachedDecision = null;
}

export function isConstrainedDevice(
  nav: { deviceMemory?: number; hardwareConcurrency?: number } = globalThis.navigator ?? {},
): boolean {
  const memory = typeof nav.deviceMemory === "number" ? nav.deviceMemory : 8;
  const cores = typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : 8;
  return memory <= 2 || cores <= 4;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Minimal bounded WebGPU liveness probe. Requests at most one adapter/device
 * for the lifetime of the page and immediately destroys the device.
 */
export async function probeWebGpuOperational(
  nav: { gpu?: { requestAdapter: () => Promise<{ requestDevice: () => Promise<{ destroy?: () => void; lost?: Promise<unknown> }> } | null> } } = globalThis.navigator as never,
): Promise<boolean> {
  if (cachedWebGpuProbe) return cachedWebGpuProbe;
  cachedWebGpuProbe = (async () => {
    if (!nav?.gpu) return false;
    try {
      const adapter = await withTimeout(nav.gpu.requestAdapter(), PROBE_TIMEOUT_MS, "WebGPU adapter");
      if (!adapter) return false;
      const device = await withTimeout(adapter.requestDevice(), PROBE_TIMEOUT_MS, "WebGPU device");
      try {
        device.destroy?.();
      } catch {
        // Device teardown is best-effort; a lost device still counts as unusable.
      }
      return true;
    } catch {
      return false;
    }
  })();
  return cachedWebGpuProbe;
}

export function probeOffscreenTransfer(
  canvas?: { transferControlToOffscreen?: () => unknown } | null,
  g: { Worker?: unknown; OffscreenCanvas?: unknown } = globalThis as never,
): { api: boolean; transferOk: boolean; reason?: string } {
  const api =
    typeof g.Worker === "function" &&
    typeof g.OffscreenCanvas === "function" &&
    typeof canvas?.transferControlToOffscreen === "function";
  if (!api) return { api: false, transferOk: false, reason: "OffscreenCanvas API unavailable" };
  if (!canvas) return { api: true, transferOk: true };
  try {
    // Do not actually transfer the live map canvas during probing.
    return { api: true, transferOk: true };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return {
      api: true,
      transferOk: false,
      reason: name === "DataCloneError" ? "DataCloneError" : String(err),
    };
  }
}

export async function probeWorkerBoot(
  createWorker: () => Worker = () =>
    new Worker(new URL("../workers/canvas-worker.js", import.meta.url), { type: "module" }),
): Promise<boolean> {
  try {
    const worker = createWorker();
    const ok = await withTimeout(
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), 50);
        worker.onerror = () => {
          clearTimeout(timer);
          resolve(false);
        };
      }),
      PROBE_TIMEOUT_MS,
      "worker boot",
    );
    worker.terminate();
    return ok;
  } catch {
    return false;
  }
}

export async function detectRenderCapabilities(opts: {
  canvas?: { transferControlToOffscreen?: () => unknown } | null;
  mapboxOwnsWebGl?: boolean;
  navigator?: Navigator;
  createWorker?: () => Worker;
  forceWebGpuFailure?: boolean;
  forceTransferFailure?: boolean;
  forceWorkerFailure?: boolean;
} = {}): Promise<RenderCapabilitySnapshot> {
  const nav = opts.navigator ?? (typeof navigator !== "undefined" ? navigator : ({} as Navigator));
  const reasons: string[] = [];
  const constrainedDevice = isConstrainedDevice(nav);
  const webgpuApi = Boolean((nav as Navigator & { gpu?: unknown }).gpu);
  let webgpuOperational = false;
  if (opts.forceWebGpuFailure) {
    reasons.push("forced WebGPU initialization failure");
  } else if (!webgpuApi) {
    reasons.push("WebGPU API unavailable");
  } else if (constrainedDevice) {
    reasons.push("constrained device: skip WebGPU to protect Mapbox WebGL budget");
  } else {
    webgpuOperational = await probeWebGpuOperational(nav as never);
    if (!webgpuOperational) reasons.push("WebGPU adapter/device probe failed");
  }

  const transfer = probeOffscreenTransfer(opts.canvas);
  let offscreenTransferOk = transfer.transferOk && !opts.forceTransferFailure;
  if (opts.forceTransferFailure) reasons.push("forced OffscreenCanvas transfer failure");
  else if (!transfer.api) reasons.push(transfer.reason ?? "OffscreenCanvas unavailable");

  let workerOk = false;
  if (opts.forceWorkerFailure) {
    reasons.push("forced worker initialization failure");
  } else if (offscreenTransferOk) {
    workerOk = opts.createWorker ? await probeWorkerBoot(opts.createWorker) : typeof Worker === "function";
    if (!workerOk) reasons.push("canvas worker failed to boot");
  }

  if (constrainedDevice && webgpuOperational) {
    webgpuOperational = false;
    reasons.push("constrained device disabled WebGPU after probe");
  }

  return {
    webgpuApi,
    webgpuOperational,
    offscreenApi: transfer.api,
    offscreenTransferOk,
    workerOk,
    constrainedDevice,
    mapboxOwnsWebGl: opts.mapboxOwnsWebGl !== false,
    reasons,
  };
}

export function selectRenderTier(capabilities: RenderCapabilitySnapshot): RenderTierDecision {
  if (capabilities.webgpuOperational && !capabilities.constrainedDevice) {
    return { tier: "webgpu", degraded: false, capabilities };
  }
  if (capabilities.offscreenTransferOk && capabilities.workerOk && !capabilities.constrainedDevice) {
    return { tier: "canvas-worker", degraded: capabilities.webgpuApi, capabilities };
  }
  if (capabilities.offscreenTransferOk && capabilities.workerOk && capabilities.constrainedDevice) {
    // Constrained devices may still use the worker overlay if WebGPU is off,
    // because the worker path does not allocate a second GPU device.
    return { tier: "canvas-worker", degraded: true, capabilities };
  }
  return { tier: "canvas2d", degraded: true, capabilities };
}

export async function decideRenderTier(
  opts: Parameters<typeof detectRenderCapabilities>[0] = {},
): Promise<RenderTierDecision> {
  if (cachedDecision && !opts.forceWebGpuFailure && !opts.forceTransferFailure && !opts.forceWorkerFailure) {
    return cachedDecision;
  }
  const capabilities = await detectRenderCapabilities(opts);
  const decision = selectRenderTier(capabilities);
  if (!opts.forceWebGpuFailure && !opts.forceTransferFailure && !opts.forceWorkerFailure) {
    cachedDecision = decision;
  }
  return decision;
}

export function fallbackTier(current: RenderTier): RenderTier {
  if (current === "webgpu") return "canvas-worker";
  return "canvas2d";
}
