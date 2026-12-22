/**
 * Emergency request (incident) creation schema (#1078).
 *
 * This is the REST twin of the GraphQL `CreateIncident` input and of
 * `components.schemas.CreateIncident` in swagger.json. scripts/schema-contract-drift.js
 * reads the `const … = z.enum([...])` / `const … = z.object({...})`
 * declarations below, so keep them as literal declarations.
 */
import { z } from 'zod'
import { geoPointSchema } from './common.ts'

export const prioritySchema = z.enum(['low', 'normal', 'high', 'critical'])
// Literal on purpose: the drift guard reads these values from source and checks
// them against GraphQL and OpenAPI; test/schema-conformance.test.js checks them
// against src/lib/field/statusVocabulary.js.
export const statusSchema = z.enum(['open', 'assigned', 'acknowledged', 'resolved'])

export const locationSchema = z.object({
  lat: geoPointSchema.shape.lat,
  lng: geoPointSchema.shape.lng,
})

export const createIncidentSchema = z.object({
  id: z.string().min(3).max(64).optional(),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  location: locationSchema,
})

export type CreateIncidentInput = z.infer<typeof createIncidentSchema>
