#!/usr/bin/env node
/**
 * Prototype registry gate (#994, reconciled by #1074, retirement rules #1075).
 *
 * Every module under src/lib/ and server/db/ is either imported by production
 * code or listed in docs/prototype-registry.json. The gate fails when:
 *   - an unreferenced module has no registry entry;
 *   - a `prototype-only` or `deprecated` module becomes imported (mark it
 *     `wired` after integration review, citing the integration);
 *   - a `wired` module loses its last import (unless it is an `entrypoint`);
 *   - a `wired` entry does not cite the PR/issue that wired it;
 *   - a `prototype-only` entry has neither an integration `issue` nor a
 *     `removeAfter` date, or a `deprecated` entry has no `removeAfter` date;
 *   - a `deprecated` module is still in the tree after its `removeAfter` date;
 *   - a registered file no longer exists.
 *
 * "Imported" means imported by a production source in src/ or server/ that is
 * not itself registered as prototype-only or deprecated: one prototype
 * importing another does not wire either of them.
 *
 * Usage: node scripts/check-prototypes.mjs [--list] [--dynamic]
 */
import { readFileSync, readdirSync } from 'node:fs'
import process from 'node:process'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STATES = ['wired', 'prototype-only', 'deprecated']
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs']
const CANDIDATE_DIRS = ['src/lib', 'server/db']
const SOURCE_DIRS = ['src', 'server']
const ISSUE_REF = /#\d+/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const isSource = (file) =>
  EXTENSIONS.some((ext) => file.endsWith(ext)) &&
  !/\.(test|spec|d)\.[jt]sx?$/.test(file) &&
  !/\.node-test\.mjs$/.test(file) &&
  !file.includes('__tests__') &&
  !file.split('/').includes('node_modules') &&
  !file.startsWith('server/tests/')

/**
 * Static module references:
 *   import x from '…' / export … from '…'   import '…' (side effect)
 *   import('…') / require('…')               new URL('…', import.meta.url) (workers, assets)
 */
const REFERENCE_PATTERNS = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
]
/** import() whose argument is not a plain string literal: needs manual review. */
const COMPUTED_DYNAMIC_IMPORT = /\bimport\s*\(\s*(?!['"][^'"]*['"]\s*\))[^)]/g

function walk(root, dir) {
  let entries
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.name === 'node_modules') return []
    return entry.isDirectory() ? walk(root, path) : [path]
  })
}

/** Every file a specifier may name, with bundler-style extension variants. */
function variants(target) {
  const bases = [target]
  // TypeScript source often imports the .js path its compiled output will use.
  if (target.endsWith('.js')) bases.push(target.slice(0, -3) + '.ts', target.slice(0, -3) + '.tsx')
  if (target.endsWith('.jsx')) bases.push(target.slice(0, -4) + '.tsx')
  if (target.endsWith('.mjs')) bases.push(target.slice(0, -4) + '.mts')
  return bases.flatMap((base) => ['', ...EXTENSIONS, ...EXTENSIONS.map((ext) => `/index${ext}`)].map((ext) => base + ext))
}

/**
 * Scan the tree and check it against the registry.
 * @param {{ root: string, registry: Record<string, object>, today?: string }} options
 */
export function checkPrototypes({ root, registry, today = new Date().toISOString().slice(0, 10) }) {
  const sources = SOURCE_DIRS.flatMap((dir) => walk(root, dir)).filter(isSource)
  const candidates = CANDIDATE_DIRS.flatMap((dir) => walk(root, dir)).filter(isSource)
  const candidateSet = new Set(candidates)
  const importers = new Map(candidates.map((file) => [file, new Set()]))
  const computedDynamicImports = []

  for (const source of sources) {
    const body = readFileSync(join(root, source), 'utf8')
    for (const match of body.matchAll(COMPUTED_DYNAMIC_IMPORT)) {
      const line = body.slice(0, match.index).split('\n').length
      computedDynamicImports.push(`${source}:${line}`)
    }
    for (const pattern of REFERENCE_PATTERNS) {
      for (const match of body.matchAll(pattern)) {
        const spec = match[1]
        const target = spec.startsWith('@/')
          ? join(root, 'src', spec.slice(2))
          : spec.startsWith('.')
            ? resolve(root, dirname(source), spec)
            : null
        if (!target) continue
        for (const candidate of variants(target)) {
          const key = relative(root, candidate).replaceAll('\\', '/')
          if (key !== source && candidateSet.has(key)) importers.get(key).add(source)
        }
      }
    }
  }

  const unwiredStates = new Set(['prototype-only', 'deprecated'])
  /** Production importers: a registered prototype importing a module does not wire it. */
  const productionImporters = (file) =>
    [...importers.get(file)].filter((importer) => !unwiredStates.has(registry[importer]?.state)).sort()

  const failures = []
  for (const file of candidates) {
    const entry = registry[file]
    const users = productionImporters(file)
    const referenced = users.length > 0
    if (!entry) {
      if (!referenced) failures.push(`${file}: no production imports; add a prototype-registry entry`)
      continue
    }
    if (!STATES.includes(entry.state)) {
      failures.push(`${file}: invalid registry state "${entry.state}" (use ${STATES.join(', ')})`)
      continue
    }
    if (entry.state !== 'wired' && referenced) {
      failures.push(`${file}: ${entry.state} but imported by ${users.join(', ')}; mark wired after integration review`)
    }
    if (entry.state === 'wired') {
      if (!referenced && !entry.entrypoint) failures.push(`${file}: no longer imported; mark prototype-only or restore integration`)
      if (!ISSUE_REF.test(entry.note ?? '')) failures.push(`${file}: wired entries must cite the integration (PR/issue #) in note`)
    }
    if (entry.removeAfter !== undefined && !ISO_DATE.test(entry.removeAfter)) {
      failures.push(`${file}: removeAfter must be a YYYY-MM-DD date`)
    }
    if (entry.issue !== undefined && !/^#\d+$/.test(entry.issue)) {
      failures.push(`${file}: issue must look like "#1234"`)
    }
    if (entry.state === 'prototype-only' && !entry.issue && !entry.removeAfter) {
      failures.push(`${file}: prototype-only entries need an integration "issue" or a "removeAfter" date`)
    }
    if (entry.state === 'deprecated') {
      if (!entry.removeAfter) failures.push(`${file}: deprecated entries need a "removeAfter" date`)
      else if (ISO_DATE.test(entry.removeAfter) && today > entry.removeAfter) {
        failures.push(`${file}: deprecated and past its removeAfter date (${entry.removeAfter}); delete it, its tests and this entry`)
      }
    }
  }
  for (const file of Object.keys(registry)) {
    if (!candidateSet.has(file)) failures.push(`${file}: registered file no longer exists`)
  }

  const unreferenced = candidates.filter((file) => productionImporters(file).length === 0)
  return { failures, candidates, unreferenced, importers: productionImporters, computedDynamicImports }
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const registry = JSON.parse(readFileSync(join(root, 'docs/prototype-registry.json'), 'utf8'))
  const result = checkPrototypes({ root, registry })

  if (process.argv.includes('--list')) {
    process.stdout.write(JSON.stringify(result.unreferenced, null, 2) + '\n')
    return
  }
  if (process.argv.includes('--dynamic')) {
    process.stdout.write(result.computedDynamicImports.join('\n') + '\n')
    return
  }
  if (result.failures.length) {
    process.stderr.write(result.failures.join('\n') + '\nSee docs/prototype-registry.md for the review process.\n')
    process.exitCode = 1
    return
  }
  process.stdout.write(
    `Prototype registry checked ${result.candidates.length} modules` +
      ` (${result.computedDynamicImports.length} computed dynamic import site(s) need manual review: --dynamic).\n`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
