import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { verifyManifestIntegrity, ManifestIntegrityError } from '../src/lib/buildManifestIntegrity.js'

const projectRoot = process.cwd()
const manifestPath = join(projectRoot, 'dist', '.vite', 'manifest.json')

if (!existsSync(manifestPath)) {
  console.error('Manifest missing: dist/.vite/manifest.json. Run npm run build first.')
  process.exit(1)
}

let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch (err) {
  console.error(`Manifest unreadable: ${manifestPath}: ${err.message || err}`)
  process.exit(1)
}

try {
  const distDir = join(projectRoot, 'dist')
  const report = verifyManifestIntegrity(manifest, { distDir })
  // Generate SRI hashes from the verified manifest asset set so release/SRI
  // outputs are derived from verified files only.
  const sriHashes = {}
  for (const entry of report.verified || []) {
    // Recompute hash from bytes on disk (already verified to exist).
    const { readFileSync } = await import('node:fs')
    const { createHash } = await import('node:crypto')
    const content = readFileSync(join(distDir, entry.file))
    sriHashes[entry.file] = `sha384-${createHash('sha384').update(content).digest('base64')}`
  }
  if (process.env.WRITE_VERIFIED_SRI === '1') {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(distDir, 'sri-verified.json'), JSON.stringify({ generatedAt: new Date().toISOString(), algorithm: 'sha384', assets: sriHashes }, null, 2))
  }
  console.log(`Manifest integrity passed: ${report.checked} asset entries verified.`)
} catch (err) {
  if (err instanceof ManifestIntegrityError) {
    console.error(err.message)
    for (const missing of err.details.missing || []) console.error(` - missing: ${missing}`)
    for (const bad of err.details.hashMismatches || []) console.error(` - hash mismatch: ${bad.file}`)
    for (const bad of err.details.disallowed || []) console.error(` - disallowed: ${bad}`)
    process.exit(1)
  }
  console.error(`Manifest integrity check failed: ${err.message || err}`)
  process.exit(1)
}
