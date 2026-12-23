// @vitest-environment node
/**
 * #1074 / #1075: the prototype registry matches a fresh scan of the tree, and
 * the gate fails on each kind of drift it is documented to catch.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkPrototypes } from '../scripts/check-prototypes.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TODAY = '2026-12-18'

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'hp-registry-'))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return root
}

const check = (files, registry, today = TODAY) => checkPrototypes({ root: fixture(files), registry, today }).failures

describe('prototype registry — the real tree (#1074)', () => {
  const registry = JSON.parse(readFileSync(join(ROOT, 'docs/prototype-registry.json'), 'utf8'))

  it('has zero drift against a fresh scanner run', () => {
    expect(checkPrototypes({ root: ROOT, registry }).failures).toEqual([])
  })

  it('cites the integration for every wired entry', () => {
    for (const [file, entry] of Object.entries(registry).filter(([, e]) => e.state === 'wired')) {
      expect(entry.note, file).toMatch(/#\d+/)
    }
  })

  it('gives every prototype-only module an integration issue or a removal date (#1075)', () => {
    for (const [file, entry] of Object.entries(registry).filter(([, e]) => e.state !== 'wired')) {
      expect(Boolean(entry.issue || entry.removeAfter), file).toBe(true)
      if (entry.state === 'deprecated') expect(entry.removeAfter, file).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('does not let a deprecated module be imported by production code (#1075)', () => {
    const { importers } = checkPrototypes({ root: ROOT, registry })
    for (const [file] of Object.entries(registry).filter(([, e]) => e.state === 'deprecated')) {
      expect(importers(file), file).toEqual([])
    }
  })
})

describe('prototype registry gate — drift detection (#1074)', () => {
  const lib = { 'src/lib/proto.ts': 'export const x = 1\n' }
  const proto = { 'src/lib/proto.ts': { state: 'prototype-only', issue: '#1', note: 'kept' } }

  it('passes an untouched prototype', () => {
    expect(check({ ...lib, 'src/app.ts': 'export {}\n' }, proto)).toEqual([])
  })

  it.each([
    ['a .js specifier for a .ts file', "import { x } from './lib/proto.js'\n"],
    ['an extensionless specifier', "import { x } from './lib/proto'\n"],
    ['the @/ alias', "import { x } from '@/lib/proto'\n"],
    ['a side-effect import', "import './lib/proto.ts'\n"],
    ['a re-export', "export { x } from './lib/proto.ts'\n"],
    ['a literal dynamic import', "const m = await import('./lib/proto.js')\n"],
    ['a worker URL', "new Worker(new URL('./lib/proto.ts', import.meta.url))\n"],
  ])('fails when a prototype becomes imported through %s', (_label, body) => {
    const failures = check({ ...lib, 'src/app.ts': body }, proto)
    expect(failures).toEqual([expect.stringContaining('src/lib/proto.ts: prototype-only but imported by src/app.ts')])
  })

  it('passes once the newly imported module is marked wired with a citation', () => {
    const files = { ...lib, 'src/app.ts': "import './lib/proto.ts'\n" }
    expect(check(files, { 'src/lib/proto.ts': { state: 'wired', note: 'Wired by #42' } })).toEqual([])
    expect(check(files, { 'src/lib/proto.ts': { state: 'wired', note: 'wired somewhere' } })).toEqual([
      expect.stringContaining('must cite the integration'),
    ])
  })

  it('does not count one prototype importing another as wiring', () => {
    const files = {
      ...lib,
      'src/lib/other.ts': "import { x } from './proto.ts'\nexport const y = x\n",
    }
    const registry = { ...proto, 'src/lib/other.ts': { state: 'prototype-only', issue: '#2', note: 'kept' } }
    expect(check(files, registry)).toEqual([])
  })

  it('ignores imports from tests', () => {
    expect(check({ ...lib, 'src/lib/proto.test.ts': "import './proto.ts'\n" }, proto)).toEqual([])
  })

  it('fails on an unregistered unreferenced module, a lost import and a missing file', () => {
    expect(check(lib, {})).toEqual([expect.stringContaining('add a prototype-registry entry')])
    expect(check(lib, { 'src/lib/proto.ts': { state: 'wired', note: '#3' } })).toEqual([
      expect.stringContaining('no longer imported'),
    ])
    expect(check({}, proto)).toEqual([expect.stringContaining('registered file no longer exists')])
  })
})

describe('prototype registry gate — retirement rules (#1075)', () => {
  const lib = { 'src/lib/old.ts': 'export {}\n' }

  it('requires an issue or a removal date for prototype-only entries', () => {
    expect(check(lib, { 'src/lib/old.ts': { state: 'prototype-only', note: 'kept' } })).toEqual([
      expect.stringContaining('need an integration "issue" or a "removeAfter" date'),
    ])
  })

  it('requires a removal date for deprecated entries', () => {
    expect(check(lib, { 'src/lib/old.ts': { state: 'deprecated', note: 'retire' } })).toEqual([
      expect.stringContaining('deprecated entries need a "removeAfter" date'),
    ])
  })

  it('fails once a deprecated module outlives its removal date', () => {
    const registry = { 'src/lib/old.ts': { state: 'deprecated', removeAfter: '2027-03-31', note: 'retire' } }
    expect(check(lib, registry, '2027-03-31')).toEqual([])
    expect(check(lib, registry, '2027-04-01')).toEqual([expect.stringContaining('past its removeAfter date (2027-03-31)')])
  })

  it('fails when a deprecated module is imported again', () => {
    const registry = { 'src/lib/old.ts': { state: 'deprecated', removeAfter: '2027-03-31', note: 'retire' } }
    expect(check({ ...lib, 'src/app.ts': "import './lib/old'\n" }, registry)).toEqual([
      expect.stringContaining('deprecated but imported by src/app.ts'),
    ])
  })
})
