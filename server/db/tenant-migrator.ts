/**
 * Tenant-aware migration coordinator (issue #872).
 *
 * Wraps the core migrator with:
 *   1. Tenant registry — a list of known tenants and their DB runners.
 *   2. Canary validation — apply changes to a designated canary tenant first;
 *      abort the fleet rollout if the canary fails.
 *   3. Version tracking — `tenant_migration_versions` table per-tenant recording
 *      last applied filename and timestamp.
 *   4. Dry-run mode — simulates the migration plan without applying any SQL.
 *   5. Policy drift detection — compares RLS policy checksums across tenants and
 *      reports tenants whose policy diverges from a reference snapshot.
 *
 * Usage:
 *   const coordinator = new TenantMigrationCoordinator(registry, { canaryId: 'canary' })
 *   const result = await coordinator.runAll()
 *   if (!result.ok) console.error(result.errors)
 *
 * CLI:
 *   tsx server/db/tenant-migrator.ts
 */

import { createHash } from 'node:crypto';
import {
  type MigrationRunner,
  type MigrationRunReport,
  type RunMigrationsOptions,
  ensureSchemaMigrationsTable,
  runMigrations,
  schemaMigrationsTable,
} from './migrator.js';

// ── Tenant registry ───────────────────────────────────────────────────────────

export interface TenantEntry {
  id: string;
  runner: MigrationRunner;
  /** Mark this tenant as the canary; it always migrates before the rest. */
  isCanary?: boolean;
}

export interface TenantRegistry {
  tenants(): TenantEntry[];
}

/** Simple in-memory registry for tests and single-process deployments. */
export class InMemoryTenantRegistry implements TenantRegistry {
  private readonly _tenants: TenantEntry[];
  constructor(tenants: TenantEntry[]) {
    this._tenants = tenants;
  }
  tenants(): TenantEntry[] {
    return this._tenants.slice();
  }
}

// ── Version tracking ──────────────────────────────────────────────────────────

const versionTable = 'tenant_migration_versions';

async function ensureVersionTable(runner: MigrationRunner): Promise<void> {
  await runner.query(
    `CREATE TABLE IF NOT EXISTS ${versionTable} (` +
      `tenant_id      TEXT NOT NULL, ` +
      `last_migration TEXT NOT NULL, ` +
      `applied_at     TIMESTAMPTZ NOT NULL DEFAULT now(), ` +
      `PRIMARY KEY (tenant_id))`
  );
}

async function recordVersion(runner: MigrationRunner, tenantId: string, lastMigration: string): Promise<void> {
  await runner.query(
    `INSERT INTO ${versionTable} (tenant_id, last_migration, applied_at) VALUES ($1, $2, now()) ` +
      `ON CONFLICT (tenant_id) DO UPDATE SET last_migration = excluded.last_migration, applied_at = excluded.applied_at`,
    [tenantId, lastMigration]
  );
}

export interface TenantVersion {
  tenantId: string;
  lastMigration: string;
  appliedAt: string;
}

export async function getTenantVersions(runner: MigrationRunner): Promise<TenantVersion[]> {
  await ensureVersionTable(runner);
  const result = await runner.query(
    `SELECT tenant_id AS "tenantId", last_migration AS "lastMigration", ` +
      `to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appliedAt" ` +
      `FROM ${versionTable}`
  );
  return result.rows as TenantVersion[];
}

// ── Policy drift detection ────────────────────────────────────────────────────

export interface RlsPolicyRow {
  schemaname: string;
  tablename: string;
  policyname: string;
  cmd: string;
  qual: string | null;
  with_check: string | null;
}

export interface PolicySnapshot {
  tenantId: string;
  checksum: string;
  policies: RlsPolicyRow[];
}

export interface PolicyDriftReport {
  drifted: Array<{ tenantId: string; referenceChecksum: string; tenantChecksum: string }>;
  ok: boolean;
}

async function fetchPolicies(runner: MigrationRunner): Promise<RlsPolicyRow[]> {
  const result = await runner.query(
    `SELECT schemaname, tablename, policyname, cmd, qual::text, with_check::text ` +
      `FROM pg_policies ORDER BY schemaname, tablename, policyname`
  );
  return result.rows as RlsPolicyRow[];
}

function checksumPolicies(policies: RlsPolicyRow[]): string {
  return createHash('sha256').update(JSON.stringify(policies)).digest('hex');
}

export async function detectPolicyDrift(
  registry: TenantRegistry,
  referenceId: string
): Promise<PolicyDriftReport> {
  const tenants = registry.tenants();
  const ref = tenants.find((t) => t.id === referenceId);
  if (!ref) {
    return {
      drifted: [],
      ok: false,
    };
  }

  const refPolicies = await fetchPolicies(ref.runner);
  const referenceChecksum = checksumPolicies(refPolicies);
  const drifted: PolicyDriftReport['drifted'] = [];

  for (const tenant of tenants) {
    if (tenant.id === referenceId) continue;
    const policies = await fetchPolicies(tenant.runner);
    const tenantChecksum = checksumPolicies(policies);
    if (tenantChecksum !== referenceChecksum) {
      drifted.push({ tenantId: tenant.id, referenceChecksum, tenantChecksum });
    }
  }

  return { drifted, ok: drifted.length === 0 };
}

// ── Coordinator ───────────────────────────────────────────────────────────────

export interface TenantMigrationCoordinatorOptions {
  /** ID of the canary tenant that runs first. Required when canary validation is on. */
  canaryId?: string;
  /** Skip canary abort on failure (runs all tenants regardless). Default false. */
  skipCanaryGuard?: boolean;
  /** Simulate migration plan without applying any SQL. Default false. */
  dryRun?: boolean;
  /** Passed through to the underlying runMigrations call. */
  migrationOptions?: Omit<RunMigrationsOptions, 'runner'>;
  log?: (message: string, ...args: unknown[]) => void;
}

export interface TenantMigrationResult {
  ok: boolean;
  dryRun: boolean;
  canaryAborted: boolean;
  results: Array<{ tenantId: string; report: MigrationRunReport }>;
  errors: Array<{ tenantId: string; error: string }>;
}

export class TenantMigrationCoordinator {
  private readonly registry: TenantRegistry;
  private readonly opts: Required<Omit<TenantMigrationCoordinatorOptions, 'canaryId' | 'migrationOptions'>> &
    Pick<TenantMigrationCoordinatorOptions, 'canaryId' | 'migrationOptions'>;

  constructor(registry: TenantRegistry, options: TenantMigrationCoordinatorOptions = {}) {
    this.registry = registry;
    this.opts = {
      canaryId: options.canaryId,
      skipCanaryGuard: options.skipCanaryGuard ?? false,
      dryRun: options.dryRun ?? false,
      migrationOptions: options.migrationOptions,
      log: options.log ?? ((msg: string, ...args: unknown[]) => console.log(msg, ...args)),
    };
  }

  async runAll(): Promise<TenantMigrationResult> {
    const { canaryId, skipCanaryGuard, dryRun, migrationOptions, log } = this.opts;
    const result: TenantMigrationResult = {
      ok: true,
      dryRun,
      canaryAborted: false,
      results: [],
      errors: [],
    };

    const tenants = this.registry.tenants();

    if (dryRun) {
      log('[tenant-migrate] dry-run: listing tenants and pending migrations (no SQL applied)');
      for (const tenant of tenants) {
        log(`[tenant-migrate] dry-run tenant=${tenant.id}${tenant.isCanary ? ' (canary)' : ''}`);
        result.results.push({ tenantId: tenant.id, report: { applied: [], upgraded: [], skipped: ['dry-run'] } });
      }
      return result;
    }

    // Identify canary
    const canaryEntry = canaryId
      ? tenants.find((t) => t.id === canaryId || t.isCanary)
      : tenants.find((t) => t.isCanary);

    const others = tenants.filter((t) => t !== canaryEntry);

    // Run canary first
    if (canaryEntry) {
      log(`[tenant-migrate] running canary tenant=${canaryEntry.id}`);
      const canaryReport = await this.runOne(canaryEntry, migrationOptions, log);
      result.results.push({ tenantId: canaryEntry.id, report: canaryReport });

      if (canaryReport.error && !skipCanaryGuard) {
        log(`[tenant-migrate] canary failed — aborting fleet rollout. error=${canaryReport.error}`);
        result.ok = false;
        result.canaryAborted = true;
        result.errors.push({ tenantId: canaryEntry.id, error: canaryReport.error });
        return result;
      }
    }

    // Run remaining tenants
    for (const tenant of others) {
      log(`[tenant-migrate] running tenant=${tenant.id}`);
      const report = await this.runOne(tenant, migrationOptions, log);
      result.results.push({ tenantId: tenant.id, report });
      if (report.error) {
        result.ok = false;
        result.errors.push({ tenantId: tenant.id, error: report.error });
      }
    }

    return result;
  }

  private async runOne(
    tenant: TenantEntry,
    migrationOptions: Omit<RunMigrationsOptions, 'runner'> | undefined,
    log: (message: string, ...args: unknown[]) => void
  ): Promise<MigrationRunReport> {
    const report = await runMigrations({
      ...migrationOptions,
      runner: tenant.runner,
      log,
    });

    // Record version if anything was applied
    const lastApplied = report.applied.at(-1) ?? report.upgraded.at(-1);
    if (lastApplied && !report.error) {
      try {
        await ensureSchemaMigrationsTable(tenant.runner);
        await ensureVersionTable(tenant.runner);
        await recordVersion(tenant.runner, tenant.id, lastApplied);
      } catch (err) {
        log(`[tenant-migrate] version tracking failed for tenant=${tenant.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return report;
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const ranViaCli = process.argv[1] && process.argv[1].endsWith('tenant-migrator.ts');

if (ranViaCli) {
  // For CLI use, build a single-tenant registry from the default pool.
  const { getClient } = await import('./connection.js');
  const client = await getClient();
  const runner: MigrationRunner = {
    name: 'cli-pool-client',
    query: (sql: string, params?: unknown[]) => client.query(sql, params),
  };
  const registry = new InMemoryTenantRegistry([{ id: 'default', runner, isCanary: false }]);
  const coordinator = new TenantMigrationCoordinator(registry, { log: console.log });
  const result = await coordinator.runAll();
  console.log('[tenant-migrate] result:', JSON.stringify(result, null, 2));
  client.release?.();
  if (!result.ok) process.exitCode = 1;
}

export default { TenantMigrationCoordinator, InMemoryTenantRegistry, detectPolicyDrift, getTenantVersions };
