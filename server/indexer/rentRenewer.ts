import { rpc, TransactionBuilder, Networks, Contract } from '@stellar/stellar-sdk';
import type { SorobanCostSummary } from '../../src/lib/soroban-state-mgmt.ts';

const TTL_THRESHOLD_LEDGERS = 10_000;
const EXTEND_TO_LEDGERS = 100_000;

export interface RentRenewalResult {
  key: string;
  previousTtl: number;
  renewed: boolean;
  txHash?: string;
  error?: string;
  skippedReason?: 'not_due' | 'subsidy_exhausted' | 'not_found' | 'error';
  priorityScore?: number;
}

export interface RentRenewalPolicy {
  budgetUnits?: number;
  costSummary?: SorobanCostSummary;
}

export class RentRenewer {
  private server: rpc.Server;
  private networkPassphrase: string;

  constructor(rpcUrl: string, networkPassphrase: string = Networks.TESTNET) {
    this.server = new rpc.Server(rpcUrl);
    this.networkPassphrase = networkPassphrase;
  }

  async checkTtl(contractId: string): Promise<number> {
    const ledgerEntries = await this.server.getLedgerEntries(
      new Contract(contractId).getFootprint(),
    );
    if (!ledgerEntries.entries.length) {
      return -1;
    }
    const entry = ledgerEntries.entries[0];
    const currentLedger = await this.server.getLatestLedger();
    return (entry.liveUntilLedgerSeq ?? 0) - currentLedger.sequence;
  }

  async renewIfNeeded(contractId: string, sourceKeypair: any, policy: RentRenewalPolicy = {}): Promise<RentRenewalResult> {
    try {
      const ttl = await this.checkTtl(contractId);
      const summaryEntry = policy.costSummary?.entries.find((e) => e.key === contractId);
      const priorityScore = summaryEntry?.priorityScore;

      if (ttl < 0) {
        return { key: contractId, previousTtl: ttl, renewed: false, error: 'Key not found', skippedReason: 'not_found', priorityScore };
      }

      if (summaryEntry && !summaryEntry.renewable) {
        return { key: contractId, previousTtl: ttl, renewed: false, skippedReason: 'subsidy_exhausted', priorityScore, error: 'Rent subsidy exhausted' };
      }

      if (ttl >= TTL_THRESHOLD_LEDGERS) {
        return { key: contractId, previousTtl: ttl, renewed: false, skippedReason: 'not_due', priorityScore };
      }

      const account = await this.server.getAccount(sourceKeypair.publicKey());
      const tx = new TransactionBuilder(account, {
        fee: '10000',
        networkPassphrase: this.networkPassphrase,
      })
        .setTimeout(30)
        .build();

      tx.sign(sourceKeypair);
      const response = await this.server.sendTransaction(tx);

      this.logRenewal(contractId, ttl, response.hash);

      return {
        key: contractId,
        previousTtl: ttl,
        renewed: true,
        txHash: response.hash,
        priorityScore,
      };
    } catch (error) {
      return {
        key: contractId,
        previousTtl: -1,
        renewed: false,
        error: error instanceof Error ? error.message : String(error),
        skippedReason: 'error',
      };
    }
  }

  private logRenewal(contractId: string, previousTtl: number, txHash: string): void {
    console.log(
      JSON.stringify({
        event: 'rent_renewal',
        contractId,
        previousTtl,
        txHash,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  async scanAndRenewAll(contractIds: string[], sourceKeypair: any, policy: RentRenewalPolicy = {}): Promise<RentRenewalResult[]> {
    const ordered = [...contractIds].sort((a, b) => {
      const pa = policy.costSummary?.entries.find((e) => e.key === a)?.priorityScore ?? 0;
      const pb = policy.costSummary?.entries.find((e) => e.key === b)?.priorityScore ?? 0;
      return pb - pa || a.localeCompare(b);
    });
    const results: RentRenewalResult[] = [];
    for (const id of ordered) {
      results.push(await this.renewIfNeeded(id, sourceKeypair, policy));
    }
    return results;
  }
}
