/**
 * Source resolution for running the server straight from TypeScript (#1076).
 *
 * The server tree (and the `src/` modules it shares with the client) is written
 * for bundler resolution: `./routes/dispatch.js` names the file that will exist
 * after a build, and `./crdt` leaves the extension out. Vite and tsc resolve
 * both to the `.ts` source; plain `node --experimental-strip-types` does not.
 *
 * This hook applies the same rule inside Node, for files in this repository
 * only: when a relative specifier does not exist as written, try `.ts`/`.tsx`
 * in place of `.js`/`.jsx`, then the extensions and `index.*`. A file that
 * exists as written always wins, so `.js`/`.ts` twins resolve exactly as they
 * did before. It must be installed before the first application import, which
 * is why `server/index.ts` loads the rest of the server with `import()`.
 */

import { existsSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs']

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Bundler-style candidates for a path that does not exist as written. */
export function sourceCandidates(path: string): string[] {
  const candidates: string[] = []
  if (path.endsWith('.js')) candidates.push(path.slice(0, -3) + '.ts', path.slice(0, -3) + '.tsx')
  if (path.endsWith('.jsx')) candidates.push(path.slice(0, -4) + '.tsx')
  for (const ext of EXTENSIONS) candidates.push(path + ext)
  for (const ext of EXTENSIONS) candidates.push(resolve(path, `index${ext}`))
  return candidates
}

/** Resolve a relative specifier the way Vite/tsc do, or return null. */
export function resolveSourcePath(specifier: string, parentPath: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  const target = resolve(dirname(parentPath), specifier)
  if (!target.startsWith(REPO_ROOT + sep) || target.split(sep).includes('node_modules')) return null
  if (isFile(target)) return null
  return sourceCandidates(target).find((candidate) => existsSync(candidate) && isFile(candidate)) ?? null
}

let installed = false

/** Idempotent: registering twice would run every resolution through two hooks. */
export function installSourceResolution(): void {
  if (installed) return
  installed = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith('file:')) {
        const found = resolveSourcePath(specifier, fileURLToPath(context.parentURL))
        if (found) return nextResolve(pathToFileURL(found).href, context)
      }
      return nextResolve(specifier, context)
    },
  })
}
