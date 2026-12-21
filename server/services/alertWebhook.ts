export type SeverityTier = 'P0' | 'P2' | 'P3';

export interface VendorSpendEvent {
  vendor: string;
  tier: SeverityTier;
  statusCode: number;
  spendUsd: number;
  limitUsd: number;
  treasuryFloorUsd: number;
  treasuryBalanceUsd: number;
}

export interface AlertWebhookResult {
  sent: boolean;
  killSwitch: 'none' | 'auto' | 'multisig_2_of_n';
  payload: { vendor: string; tier: SeverityTier; reason: string };
}

export function handleVendorSpendEvent(
  event: VendorSpendEvent,
  alertedVendors: Set<string>
): AlertWebhookResult {
  const overBilling = event.statusCode === 429 || event.spendUsd > event.limitUsd;
  const belowFloor = event.treasuryBalanceUsd < event.treasuryFloorUsd;
  if (!overBilling && !belowFloor) {
    return {
      sent: false,
      killSwitch: 'none',
      payload: { vendor: event.vendor, tier: event.tier, reason: 'ok' },
    };
  }

  const key = `${event.vendor}:${event.tier}`;
  const sent = !alertedVendors.has(key);
  alertedVendors.add(key);

  const killSwitch =
    event.tier === 'P0' && !belowFloor ? 'multisig_2_of_n' : 'auto';

  return {
    sent,
    killSwitch,
    payload: {
      vendor: event.vendor,
      tier: event.tier,
      reason: belowFloor ? 'treasury_floor_breached' : 'vendor_envelope_exceeded',
    },
  };
}
