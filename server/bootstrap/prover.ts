/**
 * Server-side Noir/UltraHonk prover (#1076: moved out of server/index.js).
 *
 * The prover warms lazily: `/zk/prove` and boot both call `ensureProver()`,
 * and `/health` reports `warming` until the CRS is loaded.
 */

import type { Request, Response } from 'express'
import { readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeBase64 } from '../base64Utils.js'
import { observeDuration } from '../middleware/metrics.ts'

const CIRCUIT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'circuits', 'target', 'aegis.json')

let noir: any = null
let backend: any = null
let ready = false
let readyPromise: Promise<void> | null = null

export function isProverReady(): boolean {
  return ready
}

async function initProver(): Promise<void> {
  const { Noir } = await import('@noir-lang/noir_js')
  const { UltraHonkBackend } = await import('@aztec/bb.js')

  const circuit = JSON.parse(readFileSync(CIRCUIT_PATH, 'utf-8'))
  circuit.bytecode = normalizeBase64(circuit.bytecode)

  noir = new Noir(circuit)
  backend = new UltraHonkBackend(circuit.bytecode, { threads: Math.max(1, cpus().length - 1) })

  console.log('[prover] Warming CRS...')
  await backend.instantiate()
  ready = true
  console.log('[prover] Ready')
}

export async function ensureProver(): Promise<void> {
  if (ready) return
  if (!readyPromise) readyPromise = initProver()
  return readyPromise
}

export async function proveHandler(req: Request, res: Response) {
  const startedAt = process.hrtime.bigint()
  let outcome = 'success'
  try {
    const { inputs } = req.body
    if (!inputs) {
      return res.status(400).json({ success: false, error: 'Missing inputs' })
    }

    await ensureProver()
    const start = Date.now()

    const { witness, returnValue } = await noir.execute(inputs)
    const { proof } = await backend.generateProof(witness)
    const nullifier = typeof returnValue === 'string' ? returnValue : String(returnValue)

    console.log(`[prover] Proof generated in ${((Date.now() - start) / 1000).toFixed(1)}s`)
    res.json({ success: true, proof: Buffer.from(proof).toString('hex'), nullifier })
  } catch (err) {
    outcome = 'error'
    console.error('[prover] Error:', err)
    res.status(500).json({ success: false, error: (err as Error).message })
  } finally {
    observeDuration('helphone_zk_proof_duration_seconds', { outcome }, Number(process.hrtime.bigint() - startedAt) / 1e9)
  }
}
