export interface CostEnvelopeStatus {
  vendor: string;
  spendUsd: number;
  budgetUsd: number;
  killed: boolean;
}

export function getMapboxKillState(status: CostEnvelopeStatus): {
  indicator: 'active' | 'killed';
  utilizationPct: number;
} {
  const utilizationPct = status.budgetUsd > 0 ? (status.spendUsd / status.budgetUsd) * 100 : 100;
  return {
    indicator: status.killed || status.spendUsd >= status.budgetUsd ? 'killed' : 'active',
    utilizationPct,
  };
}
