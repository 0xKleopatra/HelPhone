/**
 * Client-side environment variable validation using Zod.
 *
 * Validates public (non-secret) environment variables at build time.
 * Secrets should never be exposed to the client bundle.
 */
import { z } from 'zod';

const sorobanContractIdSchema = z
  .string()
  .regex(/^C[A-Z2-7]{55}$/, 'Must be a valid 56-character Stellar Soroban contract ID (C...)');

const optionalContractIdSchema = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined))
  .pipe(sorobanContractIdSchema.optional());

export const clientEnvSchema = z.object({
  VITE_STELLAR_NETWORK: z.enum(['testnet', 'mainnet']).default('testnet'),
  VITE_SUPABASE_URL: z.string().url().optional(),
  VITE_SUPABASE_ANON_KEY: z.string().min(1).optional(),
  VITE_MAPBOX_TOKEN: z.string().min(1).optional(),
  VITE_API_BASE_URL: z.string().url().optional(),
  VITE_SERVER_URL: z.string().url().optional(),
  VITE_EVENTS_URL: z.string().url().optional(),
  VITE_HELPHONE_DAO_CONTRACT_ID: optionalContractIdSchema,
  VITE_HELPHONE_DAO_ID: optionalContractIdSchema,
  VITE_AEGIS_VAULT_ID: optionalContractIdSchema,
  VITE_EMERGENCY_VAULT_ID: optionalContractIdSchema,
  VITE_MAINTAINER_VAULT_ID: optionalContractIdSchema,
});

export interface CascadeContractIds {
  daoId: string;
  aegisVaultId: string;
  emergencyVaultId: string;
  maintainerVaultId: string;
}

/**
 * Resolve and strictly validate all four Soroban contract IDs required for the
 * ISP-021 grant cascade. Fails loudly with the missing/invalid variable names
 * and never falls back to placeholder IDs.
 */
export function requireCascadeContractIds(
  env: Record<string, string | undefined> = (import.meta as { env?: Record<string, string | undefined> }).env ?? {},
): CascadeContractIds {
  const raw = {
    daoId: env.VITE_HELPHONE_DAO_CONTRACT_ID || env.VITE_HELPHONE_DAO_ID || '',
    aegisVaultId: env.VITE_AEGIS_VAULT_ID || '',
    emergencyVaultId: env.VITE_EMERGENCY_VAULT_ID || '',
    maintainerVaultId: env.VITE_MAINTAINER_VAULT_ID || '',
  };
  const missing: string[] = [];
  const invalid: string[] = [];
  const entries: Array<[string, string]> = [
    ['VITE_HELPHONE_DAO_CONTRACT_ID / VITE_HELPHONE_DAO_ID', raw.daoId],
    ['VITE_AEGIS_VAULT_ID', raw.aegisVaultId],
    ['VITE_EMERGENCY_VAULT_ID', raw.emergencyVaultId],
    ['VITE_MAINTAINER_VAULT_ID', raw.maintainerVaultId],
  ];
  for (const [label, value] of entries) {
    if (!value.trim()) {
      missing.push(label);
    } else if (!sorobanContractIdSchema.safeParse(value.trim()).success) {
      invalid.push(label);
    }
  }
  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`);
    if (invalid.length > 0) parts.push(`invalid contract ID format: ${invalid.join(', ')}`);
    throw new Error(`Cascade contract configuration error (${parts.join('; ')})`);
  }
  return {
    daoId: raw.daoId.trim(),
    aegisVaultId: raw.aegisVaultId.trim(),
    emergencyVaultId: raw.emergencyVaultId.trim(),
    maintainerVaultId: raw.maintainerVaultId.trim(),
  };
}

export type ClientEnv = z.infer<typeof clientEnvSchema>;

function validateClientEnv(): ClientEnv {
  const result = clientEnvSchema.safeParse(import.meta.env);

  if (!result.success) {
    console.error(
      '❌ Invalid client environment variables:',
      result.error.flatten().fieldErrors
    );
    // In development, throw to fail fast; in production, use defaults
    if (import.meta.env.DEV) {
      throw new Error('Invalid client environment configuration');
    }
  }

  return result.success ? result.data : clientEnvSchema.parse({});
}

export const clientEnv = validateClientEnv();
