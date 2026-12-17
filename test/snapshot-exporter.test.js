import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SorobanStateExporter, loadLatestSnapshot, verifySnapshot } from '../server/indexer/exporter'

const snapshot = {
  ledgerSequence: 4242,
  contractId: 'CTEST',
  timestamp: '2026-01-01T00:00:00.000Z',
  entries: [{ key: 'ADMIN', val: { u32: 1 }, durability: 'persistent', lastModifiedLedgerSeq: 4242 }],
  metadata: { exporterVersion: '1.0.0', totalEntries: 1, networkPassphrase: 'test', rpcUrl: 'http://rpc' },
}

describe('snapshot exporter', () => {
  let dir
  let file

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'snapshots-'))
    file = new SorobanStateExporter('CTEST', 'http://rpc', dir).saveSnapshot(snapshot)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('writes a readable snapshot and manifest with no temporary files left', () => {
    expect(readdirSync(dir).sort()).toEqual(['snapshot-4242.json', 'snapshot-4242.manifest'])
    expect(loadLatestSnapshot(dir)).toEqual(snapshot)
    expect(verifySnapshot(dir)).toEqual({ valid: true, file: 'snapshot-4242.json' })
  })

  it('rejects a single-byte corruption', () => {
    const bytes = readFileSync(file)
    bytes[10] ^= 1
    writeFileSync(file, bytes)
    expect(verifySnapshot(dir).reason).toBe('digest_mismatch')
  })

  it('rejects a snapshot whose manifest was never written', () => {
    rmSync(join(dir, 'snapshot-4242.manifest'))
    expect(verifySnapshot(dir).reason).toBe('missing_manifest')
  })
})
