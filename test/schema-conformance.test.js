// @vitest-environment node
/**
 * Schema conformance suite (#1078).
 *
 * Every migrated route rejects an invalid payload with the shared body
 * `{ success: false, error, issues: [{ path, message }] }` built in
 * server/schemas/common.ts. The incident / sync-flush surface keeps its
 * documented 422 (swagger.json, GraphQL ValidationError); everything else is 400.
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createDispatchRouters } from '../server/routes/dispatch.ts'
import { createSyncRouter } from '../server/routes/sync.ts'
import { createFederationRouter } from '../server/routes/federation.js'
import historyRouter, { clearHistoryEvents } from '../server/routes/history.js'
import { setMockReplicationLag } from '../server/db/connection.ts'
import { validate, validated } from '../server/middleware/validate.ts'
import {
  statusSchema,
  prioritySchema,
  createIncidentSchema,
  historyListQuerySchema,
  sinceVectorSchema,
  validationBody,
} from '../server/schemas/index.ts'
import { INCIDENT_STATUS_VALUES } from '../src/lib/field/statusVocabulary.js'

/** The one validation body shape every route must return. */
function expectValidationBody(res, status, path) {
  expect(res.status).toBe(status)
  expect(res.body.success).toBe(false)
  expect(typeof res.body.error).toBe('string')
  expect(Array.isArray(res.body.issues)).toBe(true)
  expect(res.body.issues.length).toBeGreaterThan(0)
  for (const issue of res.body.issues) {
    expect(Object.keys(issue).sort()).toEqual(['message', 'path'])
  }
  if (path) expect(res.body.issues.map((i) => i.path)).toContain(path)
}

function makeApp() {
  const app = express()
  app.use(express.json())
  const dispatch = createDispatchRouters({})
  app.use('/api/dispatch', dispatch.api)
  app.use('/api/sync', createSyncRouter())
  app.use('/api/federation', createFederationRouter())
  app.use('/api/history', historyRouter)
  return app
}

describe('schema modules match the shared vocabularies', () => {
  it('statusSchema lists exactly the incident status vocabulary', () => {
    expect([...statusSchema.options].sort()).toEqual([...INCIDENT_STATUS_VALUES].sort())
  })

  it('prioritySchema and createIncidentSchema match swagger.json CreateIncident', () => {
    const spec = JSON.parse(readFileSync('swagger.json', 'utf8'))
    const doc = spec.components.schemas.CreateIncident
    expect([...prioritySchema.options]).toEqual(doc.properties.priority.enum)
    expect([...statusSchema.options]).toEqual(doc.properties.status.enum)
    const required = Object.entries(createIncidentSchema.shape)
      .filter(([, field]) => !field.isOptional())
      .map(([name]) => name)
    expect(required.sort()).toEqual([...doc.required].sort())
  })

  it('clamps history limits instead of rejecting them', () => {
    expect(historyListQuerySchema.parse({ limit: '9999' }).limit).toBe(500)
    expect(historyListQuerySchema.parse({ limit: '-3' }).limit).toBe(1)
    expect(historyListQuerySchema.parse({ limit: 'abc' }).limit).toBe(50)
    expect(historyListQuerySchema.parse({}).limit).toBe(50)
  })

  it('accepts only JSON vector clocks for since_vector', () => {
    expect(sinceVectorSchema.parse(undefined)).toEqual({})
    expect(sinceVectorSchema.parse('{"a":3}')).toEqual({ a: 3 })
    expect(sinceVectorSchema.safeParse('{"a":-1}').success).toBe(false)
    expect(sinceVectorSchema.safeParse('[1,2]').success).toBe(false)
    expect(sinceVectorSchema.safeParse('not json').success).toBe(false)
  })
})

describe('validate() middleware', () => {
  it('attaches typed results and reports every failing source at once', async () => {
    const { z } = await import('zod')
    const app = express()
    app.use(express.json())
    app.post(
      '/x/:id',
      validate({ params: z.object({ id: z.string().regex(/^\d+$/) }), body: z.object({ n: z.number() }) }),
      (req, res) => res.json(validated(req)),
    )

    const ok = await request(app).post('/x/7').send({ n: 1 })
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ params: { id: '7' }, body: { n: 1 } })

    const bad = await request(app).post('/x/abc').send({ n: 'one' })
    expectValidationBody(bad, 400)
    expect(bad.body.issues.map((i) => i.path).sort()).toEqual(['id', 'n'])
    expect(bad.body).toEqual(validationBody(bad.body.issues))
  })
})

describe('invalid payloads return the shared body on every migrated route', () => {
  let app

  beforeEach(() => {
    setMockReplicationLag(100)
    clearHistoryEvents()
    app = makeApp()
  })

  // ── 422: documented incident / sync-flush contract ──────────────────────
  it('POST /api/dispatch (create incident) → 422', async () => {
    const res = await request(app).post('/api/dispatch').send({ location: { lat: 200, lng: 0 } })
    expectValidationBody(res, 422, 'location.lat')
    expect(res.body.error).toBe('validation_failed')
  })

  it('POST /api/dispatch/:id/assign → 422', async () => {
    const res = await request(app).post('/api/dispatch/INC-1/assign').send({})
    expectValidationBody(res, 422, 'responderId')
  })

  it('POST /api/dispatch/:id/ack → 422', async () => {
    const res = await request(app).post('/api/dispatch/INC-1/ack').send({ expectedVersion: -1 })
    expectValidationBody(res, 422, 'expectedVersion')
  })

  it('POST /api/dispatch/sos → 422', async () => {
    const res = await request(app).post('/api/dispatch/sos').send({ idempotencyKey: 'nope' })
    expectValidationBody(res, 422, 'idempotencyKey')
  })

  it('POST /api/sync/flush → 422', async () => {
    const res = await request(app).post('/api/sync/flush').send({ incidentId: '', baseVersion: 0 })
    expectValidationBody(res, 422)
  })

  // ── 400: everything else ────────────────────────────────────────────────
  it('POST /api/dispatch (federated origination without responder) → 400', async () => {
    const res = await request(app).post('/api/dispatch').send({ incident_id: 'INC-9' })
    expectValidationBody(res, 400, 'responder')
  })

  it('POST /api/dispatch/ack without incidentId → 400', async () => {
    const res = await request(app).post('/api/dispatch/ack').send({})
    expectValidationBody(res, 400, 'incidentId')
  })

  it('POST /api/dispatch/keys with a bad wallet and key → 400 naming both fields', async () => {
    const res = await request(app).post('/api/dispatch/keys').send({ wallet: 'x', publicKey: 'y' })
    expectValidationBody(res, 400, 'wallet')
    expect(res.body.issues.map((i) => i.path)).toContain('publicKey')
  })

  it('GET /api/dispatch/payload/:requestId with a bad id → 400', async () => {
    const res = await request(app).get('/api/dispatch/payload/bad%20id')
    expectValidationBody(res, 400, 'requestId')
  })

  it('POST /api/dispatch/audit with an unknown type → 400 unsupported_audit_type', async () => {
    const res = await request(app).post('/api/dispatch/audit').send({ type: 'other' })
    expectValidationBody(res, 400)
    expect(res.body.error).toBe('unsupported_audit_type')
  })

  it('GET /api/sync/deltas with a malformed since_vector → 400 invalid_since_vector', async () => {
    const res = await request(app).get('/api/sync/deltas?since_vector=oops')
    expectValidationBody(res, 400, 'since_vector')
    expect(res.body.error).toBe('invalid_since_vector')
  })

  it('POST /api/federation/trust-bundle/gossip without a bundle → 400', async () => {
    const res = await request(app).post('/api/federation/trust-bundle/gossip').send({})
    expectValidationBody(res, 400, 'trustBundle')
  })

  it('POST /api/federation/sync with the wrong envelope type → 400', async () => {
    const res = await request(app).post('/api/federation/sync').send({ envelope: { payloadType: 'overload' } })
    expectValidationBody(res, 400, 'envelope.payloadType')
  })

  it('POST /api/federation/settlement with an unknown action → 400', async () => {
    const res = await request(app).post('/api/federation/settlement').send({ action: 'burn' })
    expectValidationBody(res, 400, 'action')
  })

  it('POST /api/federation/settlement issue without fields → 400', async () => {
    const res = await request(app).post('/api/federation/settlement').send({ action: 'issue' })
    expectValidationBody(res, 400, 'incidentId')
  })

  it('POST /api/federation/test/revoke-identity without identity → 400', async () => {
    const res = await request(app).post('/api/federation/test/revoke-identity').send({})
    expectValidationBody(res, 400, 'identity')
  })

  it('GET /api/history with a malformed cursor → 400', async () => {
    const res = await request(app).get('/api/history?cursor=%25%25%25')
    expectValidationBody(res, 400, 'cursor')
  })

  it('GET /api/history/events with an array cursor → 400', async () => {
    const res = await request(app).get('/api/history/events?cursor=a&cursor=b')
    expectValidationBody(res, 400, 'cursor')
  })
})

describe('valid payloads still succeed after migration', () => {
  it('creates an incident and lists incidents with a clamped limit', async () => {
    const app = makeApp()
    const created = await request(app)
      .post('/api/dispatch')
      .send({ id: 'INC-SCHEMA-1', priority: 'high', location: { lat: 6.5, lng: 3.3 } })
    expect(created.status).toBe(201)
    expect(created.body.incident.id).toBe('INC-SCHEMA-1')

    const list = await request(app).get('/api/dispatch?limit=0')
    expect(list.status).toBe(200)
    expect(Array.isArray(list.body.incidents)).toBe(true)
  })

  it('keeps POST /api/sync lenient: bad operations are skipped, not rejected', async () => {
    const app = makeApp()
    const res = await request(app)
      .post('/api/sync')
      .send({ operations: [{ actor: 1 }, null, 'x'], zone: 42 })
    expect(res.status).toBe(200)
  })
})

describe('no inline typeof/range checks remain for documented fields', () => {
  // Documented in swagger.json: incident create/assign/ack, sync flush, federation, history.
  const files = ['server/routes/dispatch.ts', 'server/routes/sync.ts', 'server/routes/history.ts']
  for (const file of files) {
    it(`${file} has no typeof req.body/req.query checks`, () => {
      const src = readFileSync(file, 'utf8')
      expect(src).not.toMatch(/typeof\s+req\.(body|query|params)/)
      expect(src).not.toMatch(/z\.object\(/)
    })
  }
})
