/**
 * Deterministic cluster identity shared by every rendering / clustering tier
 * (ISP-020). IDs are derived from occupied cell membership, not backend order,
 * so a WebGPU → worker → CPU fallback cannot teleport a tapped cluster.
 */

export function clusterIdentity(cluster) {
  if (!cluster) return null;
  if (cluster.id) return String(cluster.id);
  const cells = Array.isArray(cluster.cellIds) ? [...cluster.cellIds].sort((a, b) => a - b) : [];
  if (cells.length > 0) return `cells:${cells.join(",")}`;
  const x = Number.isFinite(cluster.x) ? cluster.x.toFixed(3) : "x";
  const y = Number.isFinite(cluster.y) ? cluster.y.toFixed(3) : "y";
  const count = Number.isFinite(cluster.count) ? cluster.count : 0;
  return `xy:${x}:${y}:${count}`;
}

export function attachClusterIdentities(clusters) {
  return (clusters || []).map((cluster, index) => ({
    ...cluster,
    id: cluster.id || clusterIdentity({ ...cluster, cellIds: cluster.cellIds }) || `fallback:${index}`,
  }));
}

export function remapClusterSelection(previousId, nextClusters) {
  if (!previousId) return null;
  const next = attachClusterIdentities(nextClusters);
  return next.find((cluster) => cluster.id === previousId) ?? null;
}

/**
 * WebGPU paths may quantize centroids. Membership and counts stay authoritative;
 * coordinates are remapped onto the CPU oracle cluster with the same identity.
 */
export function reconcileClusterPrecision(gpuClusters, cpuClusters) {
  const cpuById = new Map(attachClusterIdentities(cpuClusters).map((c) => [c.id, c]));
  return attachClusterIdentities(gpuClusters).map((gpu) => {
    const cpu = cpuById.get(gpu.id);
    if (!cpu) return gpu;
    return {
      ...gpu,
      x: cpu.x,
      y: cpu.y,
      count: cpu.count,
      membership: cpu.membership ?? gpu.membership,
    };
  });
}
