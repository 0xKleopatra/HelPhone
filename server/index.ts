import express from 'express'
import cors from 'cors'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

import { normalizeBase64 } from './base64Utils.js'
import { compression } from './middleware/compression.js'
import { logger, poolMonitorMiddleware } from './middleware/logger.js'
import { getPool } from './db/connection.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = process.env.PORT || 3001

// Performance: Brotli & Gzip dynamic compression (threshold 1KB, bypass binary assets)
app.use(compression({ threshold: 1024, debug: process.env.DEBUG_COMPRESSION === 'true' }))
// Observability: structured logger + pool monitoring
app.use(logger({ slowThresholdMs: 1000 }))
app.use(poolMonitorMiddleware)

// Cross-origin isolation (#581/#605): SharedArrayBuffer-backed multithreaded
// Barretenberg proving requires COOP same-origin + COEP credentialless.
// credentialless keeps Mapbox CDN tiles/workers compatible while stripping
// credentials from no-CORS subresources. Keep in sync with vite.config.ts.
const CSP_CONNECT_SRC = [
  "'self'",
  'https://soroban-testnet.stellar.org',
  'https://mainnet.sorobanrpc.com',
  'https://horizon-testnet.stellar.org',
  'https://horizon.stellar.org',
  'https://api.mapbox.com',
  'https://events.mapbox.com',
  'https://helphone.onrender.com',
].join(' ')

app.use((_req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      `connect-src ${CSP_CONNECT_SRC}`,
      "worker-src 'self' blob:",
      "img-src 'self' data: blob: https://api.mapbox.com https://*.tiles.mapbox.com",
      "media-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  )
  next()
})

// Solves Issue 1: Restrict CORS policy on ZK Prover Server
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS 
    ? process.env.ALLOWED_ORIGINS.split(',') 
    : ['https://helphone.com', 'https://staging.helphone.com'],
  methods: ['GET', 'POST', 'OPTIONS'],
  preflightContinue: false,
  optionsSuccessStatus: 204
}))
app.use(express.json({ limit: '1mb' }))

let _noir = null
let _backend = null
let _ready = false
let _readyPromise = null
const _aggregationQueue = new Map()

async function ensureProver() {
  if (_ready) return
  if (!_readyPromise) {
    _readyPromise = initProver()
  }
  return _readyPromise
}

async function initProver() {
  const { Noir } = await import('@noir-lang/noir_js')
  const { UltraHonkBackend } = await import('@aztec/bb.js')
  const { cpus } = await import('os')

  const circuitPath = join(__dirname, '..', 'circuits', 'target', 'aegis.json')
  const circuit = JSON.parse(readFileSync(circuitPath, 'utf-8'))
  circuit.bytecode = normalizeBase64(circuit.bytecode)

  _noir = new Noir(circuit)
  _backend = new UltraHonkBackend(
    circuit.bytecode,
    { threads: Math.max(1, cpus().length - 1) }
  )

  console.log('[prover] Warming CRS...')
  await _backend.instantiate()
  _ready = true
  console.log('[prover] Ready')
}

function health(_req, res) {
  let poolStats = null
  try { poolStats = getPool().getStats() } catch {}
  res.json({
    status: _ready ? 'ready' : 'warming',
    ready: _ready,
    pool: poolStats,
    compression: { threshold: 1024, encodings: ['br', 'gzip'] },
  })
}

app.get('/health', health)
app.get('/zk/health', health)

// Extra observability: GET /health/pool exposes pool stats directly
app.get('/health/pool', (req, res) => {
  try {
    const stats = getPool().monitor()
    res.json({ ok: true, pool: stats })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

app.post('/zk/prove', async (req, res) => {
  try {
    const { inputs } = req.body
    if (!inputs) {
      return res.status(400).json({ success: false, error: 'Missing inputs' })
    }

    await ensureProver()
    const start = Date.now()

    const { witness, returnValue } = await _noir.execute(inputs)
    const proofResult = await _backend.generateProof(witness)
    const { proof } = proofResult

    const nullifier = typeof returnValue === 'string' ? returnValue : String(returnValue)

    console.log(`[prover] Proof generated in ${((Date.now() - start) / 1000).toFixed(1)}s`)

    res.json({
      success: true,
      proof: Buffer.from(proof).toString('hex'),
      nullifier,
    })
  } catch (err) {
    console.error('[prover] Error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

// Fast-path handoff (#605): the browser already proved and verified each tiny
// inner proof and committed a bundle digest on-chain. Accept the bundle into
// the background aggregation queue without making dispatch wait for folding.
app.post('/zk/aggregate', (req, res) => {
  const { commitment, proofCount, bundle } = req.body || {}
  if (typeof commitment !== 'string' || !/^[0-9a-f]{64}$/i.test(commitment)) {
    return res.status(400).json({ ok: false, error: 'commitment must be a 64-char hex digest' })
  }
  const key = commitment.toLowerCase()
  if (!_aggregationQueue.has(key)) {
    _aggregationQueue.set(key, {
      commitment: key,
      proofCount: Number(proofCount) || bundle?.proofCount || 0,
      status: 'pending',
      enqueuedAt: new Date().toISOString(),
      attempts: 0,
      bundle: bundle || null,
    })
  }
  res.status(202).json({ ok: true, ..._aggregationQueue.get(key), bundle: undefined })
})

app.get('/zk/aggregate/:commitment', (req, res) => {
  const entry = _aggregationQueue.get(String(req.params.commitment).toLowerCase())
  if (!entry) return res.status(404).json({ ok: false, error: 'Unknown bundle commitment' })
  res.json({ ok: true, ...entry, bundle: undefined })
})

app.listen(PORT, () => {
  console.log(`ZK Prover on http://localhost:${PORT}`)
  ensureProver().catch(err => console.error('[prover] Init failed:', err))
})
