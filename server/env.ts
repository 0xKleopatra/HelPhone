/**
 * Server-side environment variable validation using Zod.
 *
 * Validates all required server environment variables at startup.
 * Fails loudly if required variables are missing or invalid.
 */
import { z } from 'zod';

export const CORS_MAX_AGE = 86400;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://helphone.com',
  'https://staging.helphone.com',
];

function escapeOriginPattern(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileOriginPattern(raw: string): RegExp | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const explicitRegex = /\\|\.\*|^\^|\$$/.test(trimmed);
  let source: string;
  if (explicitRegex) {
    source = trimmed;
    if (!source.startsWith('^')) source = `^${source}`;
    if (!source.endsWith('$')) source += '$';
  } else if (trimmed.includes('*')) {
    source = `^${trimmed.split('*').map(escapeOriginPattern).join('.*')}$`;
  } else {
    source = `^${escapeOriginPattern(trimmed)}$`;
  }
  try {
    return new RegExp(source);
  } catch {
    try {
      return new RegExp(`^${escapeOriginPattern(trimmed)}$`);
    } catch {
      return null;
    }
  }
}

export function parseAllowedOrigins(raw?: string): string[] {
  if (!raw?.trim()) return [...DEFAULT_ALLOWED_ORIGINS];
  return raw.split(',').map((origin) => origin.trim()).filter(Boolean);
}

export function getAllowedOriginPatterns(): string[] {
  return parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
}

export function getAllowedOriginRegexes(): RegExp[] {
  return getAllowedOriginPatterns()
    .map(compileOriginPattern)
    .filter((pattern): pattern is RegExp => pattern !== null);
}

export const serverEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().url(),
  STELLAR_SECRET_KEY: z.string().min(56),
  STELLAR_NETWORK: z.enum(['testnet', 'mainnet']).default('testnet'),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_KEY: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  SESSION_SECRET: z.string().min(32).optional(),
  METRICS_BEARER_TOKEN: z.string().min(16).optional(),
  WHITELIST_ADMIN_TOKEN: z.string().min(16).optional(),
  REDIS_URL: z.string().url().optional(),
  TURN_URLS: z.string().optional(),
  TURN_USERNAME: z.string().optional(),
  TURN_CREDENTIAL: z.string().optional(),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  STELLAR_RPC_URL: z.string().url().optional(),
  STELLAR_RPC_FALLBACK_URLS: z.string().optional(),
  HELPHONE_DAO_CONTRACT_ID: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
  AEGIS_VAULT_ID: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
  EMERGENCY_VAULT_ID: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
  MAINTAINER_VAULT_ID: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
  INDEXER_MAX_QUEUE: z.coerce.number().int().positive().max(100_000).default(1000),
  POOL_PRESSURE_THRESHOLD: z.coerce.number().min(0.1).max(0.99).default(0.8),
  INDEXER_RENEWER_SINGLE_INSTANCE: z.enum(['true', 'false']).optional(),
  RENT_RENEWAL_BUDGET: z.coerce.number().int().positive().max(100).optional(),
  TX_MAX_LEDGER_STALENESS: z.coerce.number().int().positive().max(16).default(2),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') return;
  for (const key of ['SESSION_SECRET', 'METRICS_BEARER_TOKEN', 'WHITELIST_ADMIN_TOKEN'] as const) {
    if (!env[key]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'required in production' });
  }
  const cascadeKeys = ['HELPHONE_DAO_CONTRACT_ID', 'AEGIS_VAULT_ID', 'EMERGENCY_VAULT_ID', 'MAINTAINER_VAULT_ID'] as const;
  const present = cascadeKeys.filter((key) => Boolean(env[key]));
  if (present.length > 0 && present.length < cascadeKeys.length) {
    for (const key of cascadeKeys) {
      if (!env[key]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'required when any cascade contract ID is set' });
    }
  }
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * Mask a secret value for safe logging.
 * Shows first 4 and last 4 characters, masks the rest.
 */
export function maskSecret(value: string): string {
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}${'*'.repeat(value.length - 8)}${value.slice(-4)}`;
}

function validateServerEnv(): ServerEnv {
  const result = serverEnvSchema.safeParse(process.env);

  if (!result.success) {
    if (process.env.NODE_ENV === 'test') {
      return {
        NODE_ENV: 'test',
        PORT: 3001,
        DATABASE_URL: 'postgresql://test:test@localhost:5432/helphone_test',
        STELLAR_SECRET_KEY: 'SB' + 'A'.repeat(54),
        STELLAR_NETWORK: 'testnet',
        LOG_LEVEL: 'info',
      };
    }
    const errors = result.error.flatten().fieldErrors;
    console.error('❌ Invalid server environment variables:');
    for (const [key, msgs] of Object.entries(errors)) {
      console.error(`  ${key}: ${msgs?.join(', ')}`);
    }
    throw new Error('Server environment validation failed');
  }

  return result.data;
}

export const serverEnv = validateServerEnv();

export interface MaintenanceConfig {
  enabled: boolean;
  bloatThresholdPct: number;
  windowStartHour: number;
  windowEndHour: number;
  intervalMs: number;
  reindexCooldownMs: number;
  minTableTuples: number;
    partitionEvictionEnabled?: boolean;
    partitionRetentionDays?: number;
    partitionReversalDays?: number;
    partitionEvictionDryRun?: boolean;
}

function envNumber(raw: string | undefined, fallback: number, bounds: { min: number; max: number }): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= bounds.min && n <= bounds.max ? n : fallback;
}

export function getMaintenanceConfig(env: NodeJS.ProcessEnv = process.env): MaintenanceConfig {
  return {
    enabled: env.DB_MAINTENANCE_ENABLED === 'true',
    bloatThresholdPct: envNumber(env.DB_BLOAT_THRESHOLD_PCT, 20, { min: 1, max: 100 }),
    windowStartHour: Math.trunc(envNumber(env.DB_MAINTENANCE_WINDOW_START_UTC, 2, { min: 0, max: 23 })),
    windowEndHour: Math.trunc(envNumber(env.DB_MAINTENANCE_WINDOW_END_UTC, 5, { min: 0, max: 23 })),
    intervalMs: envNumber(env.DB_MAINTENANCE_INTERVAL_MS, 15 * 60_000, { min: 1_000, max: 24 * 3_600_000 }),
    reindexCooldownMs: envNumber(env.DB_REINDEX_COOLDOWN_MS, 7 * 24 * 3_600_000, { min: 0, max: 365 * 24 * 3_600_000 }),
    minTableTuples: envNumber(env.DB_MAINTENANCE_MIN_TUPLES, 1_000, { min: 0, max: Number.MAX_SAFE_INTEGER }),
      partitionEvictionEnabled: env.DB_PARTITION_EVICTION_ENABLED === 'true',
      partitionRetentionDays: envNumber(env.DB_PARTITION_RETENTION_DAYS, 90, { min: 1, max: 3650 }),
      partitionReversalDays: envNumber(env.DB_PARTITION_REVERSAL_DAYS, 7, { min: 1, max: 90 }),
      partitionEvictionDryRun: env.DB_PARTITION_EVICTION_DRY_RUN === 'true',
  };
}
