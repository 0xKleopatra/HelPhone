import { describe, expect, it, beforeEach } from "vitest";
import {
  detectRenderCapabilities,
  selectRenderTier,
  fallbackTier,
  resetRenderTierCache,
  isConstrainedDevice,
} from "../src/lib/renderTier.ts";
import { attachClusterIdentities, remapClusterSelection, reconcileClusterPrecision } from "../src/lib/clusterIdentity.js";
import { mergeCells } from "../src/lib/spatialCluster/mergeCells.js";
import { createGridParams } from "../src/lib/spatialCluster/gridParams.js";

describe("ISP-020 render tier selection", () => {
  beforeEach(() => resetRenderTierCache());

  it("treats constrained devices as unable to take the WebGPU tier", async () => {
    expect(isConstrainedDevice({ deviceMemory: 2, hardwareConcurrency: 8 })).toBe(true);
    const caps = await detectRenderCapabilities({
      navigator: { deviceMemory: 2, hardwareConcurrency: 4, gpu: { requestAdapter: async () => ({ requestDevice: async () => ({ destroy() {} }) }) } },
      canvas: { transferControlToOffscreen() {} },
    });
    const decision = selectRenderTier(caps);
    expect(decision.tier).not.toBe("webgpu");
  });

  it("falls back from forced WebGPU failure without selecting every tier", async () => {
    const caps = await detectRenderCapabilities({
      forceWebGpuFailure: true,
      canvas: { transferControlToOffscreen() {} },
      navigator: { deviceMemory: 8, hardwareConcurrency: 8 },
    });
    const decision = selectRenderTier(caps);
    expect(["canvas-worker", "canvas2d"]).toContain(decision.tier);
    expect(decision.capabilities.webgpuOperational).toBe(false);
  });

  it("uses canvas2d when transfer or worker boot fails", async () => {
    const caps = await detectRenderCapabilities({
      forceWebGpuFailure: true,
      forceTransferFailure: true,
      forceWorkerFailure: true,
      navigator: { deviceMemory: 8, hardwareConcurrency: 8 },
    });
    expect(selectRenderTier(caps).tier).toBe("canvas2d");
    expect(fallbackTier("webgpu")).toBe("canvas-worker");
    expect(fallbackTier("canvas-worker")).toBe("canvas2d");
  });
});

describe("ISP-020 cluster identity", () => {
  it("keeps deterministic ids and remaps a tapped cluster after fallback", () => {
    const params = createGridParams({ width: 96, height: 96, cellSize: 24, originX: 0, originY: 0, maxPoints: 16 });
    const grid = {
      cellCount: new Uint32Array(params.gridW * params.gridH),
      cellSum: new Uint32Array(params.gridW * params.gridH * 2),
      cellRadius: new Uint32Array(params.gridW * params.gridH),
    };
    grid.cellCount[0] = 10;
    const clusters = attachClusterIdentities(mergeCells(grid, params, { minPts: 1, relativeDensity: 0 }));
    expect(clusters[0].id).toBeTruthy();
    expect(remapClusterSelection(clusters[0].id, clusters)?.count).toBe(clusters[0].count);
    const reconciled = reconcileClusterPrecision(
      [{ ...clusters[0], x: clusters[0].x + 0.4 }],
      clusters,
    );
    expect(reconciled[0].id).toBe(clusters[0].id);
    expect(reconciled[0].count).toBe(clusters[0].count);
  });
});
