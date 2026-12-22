// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Pages that are deliberately not routed (#1098). Remove an entry when the page
// is routed or deleted.
const UNROUTED = {
  'Help-new': 'abandoned strangler rewrite of Help.jsx, awaiting removal',
  VaultDashboard: 'never routed, awaiting a decision to route or remove',
}

const pages = readdirSync('src/pages')
  .filter((file) => /\.(jsx|tsx)$/.test(file) && !file.includes('.test.'))
  .map((file) => file.replace(/\.(jsx|tsx)$/, ''))

const routed = [...readFileSync('src/main.tsx', 'utf8').matchAll(/import\(["']\.\/pages\/([\w-]+)["']\)/g)].map(
  (match) => match[1],
)

describe('route inventory', () => {
  it('routes every page or records why not', () => {
    expect(pages.filter((page) => !routed.includes(page) && !(page in UNROUTED))).toEqual([])
  })

  it('has no stale allowlist entries', () => {
    expect(Object.keys(UNROUTED).filter((page) => !pages.includes(page) || routed.includes(page))).toEqual([])
  })
})
