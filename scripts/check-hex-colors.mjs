#!/usr/bin/env node
// Fails when src/ gains raw hex colours outside the token files (HP #1094).
// Exceptions live in config/hex-allowlist.json; see docs/onboarding-ladder.md.
//
//   node scripts/check-hex-colors.mjs           check against the allowlist
//   node scripts/check-hex-colors.mjs --write   re-record counts (keeps expiry and reason)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWLIST = path.join(ROOT, 'config', 'hex-allowlist.json')

export const TOKEN_FILES = ['src/theme/tokens.ts', 'src/styles/theme.css', 'src/styles/themeEngine.ts']
const EXTENSIONS = /\.(css|[cm]?[jt]sx?)$/
// Not preceded by `&` (HTML entities) or a word character (URL fragments).
const HEX = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g

/** Comments often cite issue numbers such as #770, which look like short hex. */
export function findHex(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  return code.match(HEX) ?? []
}

export function scan(root = ROOT) {
  const counts = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (EXTENSIONS.test(entry.name)) {
        const file = path.relative(root, full).split(path.sep).join('/')
        if (TOKEN_FILES.includes(file)) continue
        const count = findHex(fs.readFileSync(full, 'utf8')).length
        if (count > 0) counts[file] = count
      }
    }
  }
  walk(path.join(root, 'src'))
  return counts
}

export function violations(counts, allowlist, today = new Date().toISOString().slice(0, 10)) {
  const problems = []
  for (const [file, count] of Object.entries(counts)) {
    const entry = allowlist[file]
    if (!entry) problems.push(`${file}: ${count} raw hex colour(s) and no allowlist entry`)
    else if (count > entry.max) problems.push(`${file}: ${count} raw hex colours, allowlist permits ${entry.max}`)
    else if (entry.expires < today) problems.push(`${file}: allowlist entry expired on ${entry.expires}`)
  }
  for (const [file, entry] of Object.entries(allowlist)) {
    const count = counts[file] ?? 0
    if (count < entry.max) problems.push(`${file}: lower the allowlist to ${count} (or remove the entry)`)
  }
  return problems
}

export function readAllowlist() {
  return JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8'))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const counts = scan()
  if (process.argv.includes('--write')) {
    const previous = fs.existsSync(ALLOWLIST) ? readAllowlist() : {}
    const next = {}
    for (const file of Object.keys(counts).sort()) {
      next[file] = {
        max: counts[file],
        expires: previous[file]?.expires ?? '2027-06-30',
        reason: previous[file]?.reason ?? 'pre-existing, not yet migrated',
      }
    }
    fs.writeFileSync(ALLOWLIST, `${JSON.stringify(next, null, 2)}\n`)
  } else {
    const problems = violations(counts, readAllowlist())
    if (problems.length > 0) {
      console.error(problems.join('\n'))
      process.exit(1)
    }
    console.log('check-hex-colors: OK')
  }
}
