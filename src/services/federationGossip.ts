export const GOSSIP_FANOUT_K = 3;

export interface GossipEnvelope {
  id: string;
  origin: string;
  vectorClock: Record<string, number>;
  anchoredProof?: string;
}

export function selectGossipTargets(
  peers: readonly string[],
  origin: string,
  fanout: number = GOSSIP_FANOUT_K,
): string[] {
  const candidates = peers.filter((p) => p !== origin);
  return candidates.slice(0, Math.min(fanout, candidates.length));
}

export function isValidGossipEnvelope(envelope: GossipEnvelope): boolean {
  return Boolean(envelope.id && envelope.origin && envelope.anchoredProof && envelope.anchoredProof.length > 0);
}

export function diffVectorClocks(
  local: Record<string, number>,
  remote: Record<string, number>,
): string[] {
  const missingOrStale: string[] = [];
  for (const [node, remoteSeq] of Object.entries(remote)) {
    if ((local[node] ?? 0) < remoteSeq) {
      missingOrStale.push(node);
    }
  }
  return missingOrStale;
}

export function mergeVectorClocks(
  local: Record<string, number>,
  remote: Record<string, number>,
): Record<string, number> {
  const merged: Record<string, number> = { ...local };
  for (const [node, seq] of Object.entries(remote)) {
    merged[node] = Math.max(merged[node] ?? 0, seq);
  }
  return merged;
}
