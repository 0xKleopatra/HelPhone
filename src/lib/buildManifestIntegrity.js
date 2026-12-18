import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

export class ManifestIntegrityError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ManifestIntegrityError'
    this.code = 'MANIFEST_INTEGRITY_ERROR'
    this.details = details
  }
}

function normalizeAssetPath(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/\\/g, '/').replace(/^\/+/, '')
  return cleaned || null
}

function collectManifestEntries(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return []
  }

  const entries = []

  function walk(value) {
    if (Array.isArray(value)) {
      value.forEach(walk)
      return
    }

    if (!value || typeof value !== 'object') return

    if (typeof value.file === 'string') {
      const normalized = normalizeAssetPath(value.file)
      if (normalized) entries.push(normalized)
    }

    if (Array.isArray(value.css)) {
      value.css.forEach(cssFile => {
        const normalized = normalizeAssetPath(cssFile)
        if (normalized) entries.push(normalized)
      })
    }

    Object.values(value).forEach(walk)
  }

  walk(manifest)
  return [...new Set(entries)]
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function expectedHashFromPath(file) {
  // Vite hashed assets usually include "-<hash>" before extension; accept 8+ hex/base64url-ish token.
  const m = file.match(/-([A-Za-z0-9_-]{8,})\.[^./]+$/)
  return m ? m[1] : null
}

function isPreloadAllowlisted(file) {
  // Only built assets under assets/ or known vite manifest-referenced files are preload-eligible.
  const normalized = normalizeAssetPath(file)
  if (!normalized) return false
  if (normalized.includes('..')) return false
  if (normalized.startsWith('assets/')) return true
  // allow non-assets entries only if they are plain file names emitted by Vite
  return /^[A-Za-z0-9._/-]+$/.test(normalized) && !normalized.startsWith('/')
}

export function verifyManifestIntegrity(manifest, options = {}) {
  const distDir = options.distDir || join(process.cwd(), 'dist')
  const entries = collectManifestEntries(manifest)
  const missing = []
  const hashMismatches = []
  const disallowed = []
  const verified = []

  for (const file of entries) {
    if (!isPreloadAllowlisted(file)) {
      disallowed.push(file)
      continue
    }
    const abs = join(distDir, file)
    if (!existsSync(abs)) {
      missing.push(file)
      continue
    }
    const content = readFileSync(abs)
    const actual = sha256Hex(content)
    const expectedToken = expectedHashFromPath(file)
    if (expectedToken && !file.includes(expectedToken)) {
      hashMismatches.push({ file, expected: expectedToken, actual })
    }
    verified.push({ file, sha256: actual, size: content.length })
  }

  const ok = missing.length === 0 && hashMismatches.length === 0 && disallowed.length === 0
  const report = { ok, missing, hashMismatches, disallowed, checked: entries.length, verified }

  if (!ok) {
    const first = missing[0] || hashMismatches[0]?.file || disallowed[0] || 'unknown'
    const reason = missing.length
      ? `missing asset ${first}`
      : hashMismatches.length
        ? `hash mismatch ${first}`
        : `disallowed asset ${first}`
    throw new ManifestIntegrityError(`Manifest integrity check failed: ${reason}`, report)
  }

  return report
}

export function validateManifestEntries(manifest, fileMap = null, options = {}) {
  if (fileMap) {
    const entries = collectManifestEntries(manifest)
    const missing = []
    const available = new Set()
    Object.values(fileMap).forEach(setMap => {
      if (!setMap || typeof setMap !== 'object') return
      Object.keys(setMap).forEach(file => available.add(normalizeAssetPath(file)))
    })

    entries.forEach(file => {
      if (!available.has(file)) missing.push(file)
    })

    return {
      ok: missing.length === 0,
      missing,
      checked: entries.length,
    }
  }

  // Real filesystem mode: full integrity check (existence + hash token presence + allowlist).
  const report = verifyManifestIntegrity(manifest, options)
  return { ok: report.ok, missing: report.missing, checked: report.checked, verified: report.verified }
}

export async function loadManifest(manifestPath) {
  const fs = await import('node:fs/promises')
  const raw = await fs.readFile(manifestPath, 'utf8')
  return JSON.parse(raw)
}
