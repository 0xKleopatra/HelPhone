import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Arabic has more plural forms than English, so keys are compared without the suffix.
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/

export function flattenKeys(node, prefix = '') {
  return Object.entries(node).flatMap(([key, value]) =>
    value && typeof value === 'object' ? flattenKeys(value, `${prefix}${key}.`) : [`${prefix}${key}`],
  )
}

const baseKeys = (messages) => new Set(flattenKeys(messages).map((key) => key.replace(PLURAL_SUFFIX, '')))

/**
 * Compare every locale with English. `locales` is { lang: { namespace: messages } }.
 * Allowlisted gaps are `lang:namespace:key` strings, valid through `expires`.
 */
export function findParityProblems(locales, allowlist, today) {
  const problems = []
  const expired = today > allowlist.expires
  const allowed = new Set(allowlist.gaps)
  const used = new Set()
  const { en, ...others } = locales

  for (const [lang, namespaces] of Object.entries(others)) {
    for (const namespace of new Set([...Object.keys(en), ...Object.keys(namespaces)])) {
      const source = baseKeys(en[namespace] ?? {})
      const target = baseKeys(namespaces[namespace] ?? {})
      for (const key of source) {
        if (target.has(key)) continue
        const gap = `${lang}:${namespace}:${key}`
        used.add(gap)
        if (!allowed.has(gap)) problems.push(`missing ${gap}`)
        else if (expired) problems.push(`allowlist expired ${allowlist.expires}: ${gap}`)
      }
      for (const key of target) {
        if (!source.has(key)) problems.push(`not in English ${lang}:${namespace}:${key}`)
      }
    }
  }
  for (const gap of allowed) {
    if (!used.has(gap)) problems.push(`stale allowlist entry ${gap}`)
  }
  return problems
}

export function loadLocales(dir) {
  return Object.fromEntries(
    fs.readdirSync(dir).map((lang) => [
      lang,
      Object.fromEntries(
        fs
          .readdirSync(path.join(dir, lang))
          .filter((file) => file.endsWith('.json'))
          .map((file) => [file.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, lang, file), 'utf8'))]),
      ),
    ]),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const allowlist = JSON.parse(fs.readFileSync(path.join(root, 'config/i18n-allowlist.json'), 'utf8'))
  const problems = findParityProblems(
    loadLocales(path.join(root, 'public/locales')),
    allowlist,
    new Date().toISOString().slice(0, 10),
  )
  if (problems.length) {
    console.error(`locale parity failed (${problems.length}):\n${problems.join('\n')}`)
    process.exit(1)
  }
  console.log(`locale key sets match; ${allowlist.gaps.length} allowlisted gaps expire ${allowlist.expires}`)
}
