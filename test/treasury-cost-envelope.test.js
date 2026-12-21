import { describe, it, expect } from 'vitest';
import { getMapboxKillState } from '../src/lib/treasuryCostEnvelope.ts';

describe('getMapboxKillState (#1059)', () => {
  it('shows killed indicator when vendor budget is exhausted', () => {
    expect(getMapboxKillState({ vendor: 'mapbox', spendUsd: 100, budgetUsd: 100, killed: false })).toEqual({
      indicator: 'killed',
      utilizationPct: 100,
    });
    expect(getMapboxKillState({ vendor: 'mapbox', spendUsd: 40, budgetUsd: 100, killed: false })).toEqual({
      indicator: 'active',
      utilizationPct: 40,
    });
  });
});
