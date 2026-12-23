import { rpc, TransactionBuilder, Networks, Contract, Operation, SorobanDataBuilder } from '@stellar/stellar-sdk';
import type { SorobanCostSummary } from '../../src/lib/soroban-state-mgmt.ts';
import { acquireRenewerLock, releaseRenewerLock } from './renewerLock.ts';
import { getRedis } from '../lib/redis.ts';
import { bumpFootprintEpoch, patchOpsSnapshot } from '../opsMetrics.ts';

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
    const redis = await getRedis();
    const singleInstance = process.env.INDEXER_RENEWER_SINGLE_INSTANCE === 'true';
    const lock = await acquireRenewerLock(contractId, redis, { singleInstanceFallback: singleInstance });
    patchOpsSnapshot((ops) => {
      ops.renewer.lockMode = lock.mode;
      ops.renewer.degraded = lock.mode === 'deferred';
    });
    if (!lock.acquired || !lock.token) {
      return {
        key: contractId,
        previousTtl: -1,
        renewed: false,
        skippedReason: 'error',
        error: lock.reason === 'redis_unavailable'
          ? 'Rent renewal deferred: Redis unavailable and single-instance fallback is disabled'
          : 'Rent renewal lock not acquired',
      };
    }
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
      const contract = new Contract(contractId);
      const tx = new TransactionBuilder(account, {
        fee: '10000',
        networkPassphrase: this.networkPassphrase,
      })
        .setSorobanData(new SorobanDataBuilder().setReadOnly([contract.getFootprint()]).build())
        .addOperation(Operation.extendFootprintTtl({ extendTo: EXTEND_TO_LEDGERS }))
        .setTimeout(30)
        .build();

      const sim = await this.server.simulateTransaction(tx);
      if ((sim as { error?: unknown }).error) {
        throw new Error(`extendFootprintTtl simulation failed: ${String((sim as { error?: unknown }).error)}`);
      }
      const prepared = rpc.assembleTransaction(tx, sim as never).build();
      prepared.sign(sourceKeypair);
      const response = await this.server.sendTransaction(prepared);
      if ((response as { status?: string }).status === 'ERROR') {
        throw new Error('extendFootprintTtl submission failed');
      }

      this.logRenewal(contractId, ttl, response.hash);
      bumpFootprintEpoch();
      patchOpsSnapshot((ops) => {
        ops.renewer.lastRunAt = Date.now();
        ops.renewer.lagMs = 0;
        ops.footprint.epoch = ops.footprint.epoch + 1;
      });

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
    } finally {
      await releaseRenewerLock(contractId, lock.token, redis, lock.mode);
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
    const budget = policy.budgetUnits ?? Number(process.env.RENT_RENEWAL_BUDGET || 8);
    for (const id of ordered.slice(0, Math.max(1, budget))) {
      const jitter = 50 + Math.floor(Math.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, jitter));
      results.push(await this.renewIfNeeded(id, sourceKeypair, policy));
    }
    return results;
  }
}
