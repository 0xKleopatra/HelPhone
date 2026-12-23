let workerInstance = null;
let messageIdCounter = 0;
const pendingMessages = new Map();

const COMPLETION_ACTIONS = new Set([
  "warmProverComplete",
  "initHumanityComplete",
  "isProverReadyResult",
  "warmFastPathComplete",
  "fastPathComplete",
  "configureComplete",
]);

function getOrCreateWorker() {
  if (workerInstance) return workerInstance;

  workerInstance = new Worker(
    new URL("../workers/zk-worker.js", import.meta.url),
    {
      type: "module",
    },
  );

  workerInstance.onmessage = (event) => {
    const { id, action, message, error, ready, success, result } = event.data;
    const pending = pendingMessages.get(id);

    if (pending) {
      if (action === "log") {
        pending.onLog?.(message);
      } else if (action === "error") {
        pending.reject(new Error(error));
        pendingMessages.delete(id);
      } else if (COMPLETION_ACTIONS.has(action)) {
        pending.resolve({ ready, success, result });
        pendingMessages.delete(id);
      }
    }
  };

  workerInstance.onerror = (error) => {
    console.error("Worker error:", error);
    workerInstance = null;
  };

  return workerInstance;
}

export function warmProverAsync(onLog = () => {}) {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, { resolve, reject, onLog });
    worker.postMessage({ id, action: "warmProver" });
  });
}

export function isProverReadyAsync() {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, {
      resolve: (data) => resolve(data.ready),
      reject,
    });
    worker.postMessage({ id, action: "isProverReady" });
  });
}

export function initHumanityAsync(onLog = () => {}) {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, { resolve, reject, onLog });
    worker.postMessage({ id, action: "initHumanity" });
  });
}

/**
 * Warm the fast-path prover (load circuit, compile/instantiate backend, cache
 * the keccak verification key) inside the worker.
 */
export function warmFastPathAsync({ threads, onLog = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, {
      resolve: (data) => resolve(data.result ?? null),
      reject,
      onLog,
    });
    worker.postMessage({ id, action: "warmFastPath", payload: { threads } });
  });
}

/**
 * Prove and verify a fast-path bundle inside the worker. The returned result
 * includes the commitment-anchored bundle plus phase timings; background
 * aggregation stays off this critical path.
 */
export function proveFastPathAsync({
  instances,
  deadlineMs,
  threads,
  onLog = () => {},
} = {}) {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, {
      resolve: (data) => resolve(data.result ?? null),
      reject,
      onLog,
    });
    worker.postMessage({
      id,
      action: "proveFastPath",
      payload: { instances, deadlineMs, threads },
    });
  });
}

export function configureWorkerAsync({ threads } = {}) {
  return new Promise((resolve, reject) => {
    const worker = getOrCreateWorker();
    const id = ++messageIdCounter;
    pendingMessages.set(id, {
      resolve: (data) =>
        resolve({
          success: data.success,
          threads: data.result?.threads ?? data.threads,
        }),
      reject,
    });
    worker.postMessage({ id, action: "configure", payload: { threads } });
  });
}

export function terminateWorker() {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
    pendingMessages.clear();
    messageIdCounter = 0;
  }
}
