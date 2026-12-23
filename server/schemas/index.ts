/**
 * Shared REST schema layer (#1078): one zod module per resource.
 * Routes import from here; scripts/schema-contract-drift.js reads the
 * resource modules to check them against GraphQL and swagger.json.
 */
export * from './common.ts'
export * from './request.ts'
export * from './dispatch.ts'
export * from './sync.ts'
export * from './federation.ts'
export * from './history.ts'
