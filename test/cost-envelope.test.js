import { describe, it, expect } from 'vitest';
import { handleVendorSpendEvent } from '../server/services/alertWebhook.ts';

describe('alertWebhook (#1058)', () => {
  it('triggers one PII-free alert and enforces tier kill switch + treasury floor', () => {
    const alerted = new Set();
    const first = handleVendorSpendEvent(
      {
        vendor: 'mapbox',
        tier: 'P2',
        statusCode: 429,
        spendUsd: 120,
        limitUsd: 100,
        treasuryFloorUsd: 500,
        treasuryBalanceUsd: 1000,
      },
      alerted
    );
    expect(first.sent).toBe(true);
    expect(first.killSwitch).toBe('auto');
    expect(JSON.stringify(first.payload)).not.toMatch(/email|phone|wallet/i);

    const p0Floor = handleVendorSpendEvent(
      {
        vendor: 'rpc',
        tier: 'P0',
        statusCode: 200,
        spendUsd: 50,
        limitUsd: 100,
        treasuryFloorUsd: 500,
        treasuryBalanceUsd: 400,
      },
      alerted
    );
    expect(p0Floor.killSwitch).toBe('auto');
  });
});
