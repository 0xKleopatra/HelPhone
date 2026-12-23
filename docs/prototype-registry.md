# Prototype registry

`prototype-registry.json` records every module under `src/lib/` and
`server/db/` that production code does not import, plus every module that was
once a prototype and has since been wired. It is an inventory, not a claim that
a prototype runs in the shipped app.

Run `npm run check:prototypes` before submitting a change. It runs in CI (the
`Prototype registry` workflow and the quality job in `ci.yml`), in the Husky
pre-commit hook, and as a registry consistency test in `npm test`
(`test/prototype-registry.test.js`).

## States

| State | Meaning | Required fields |
|---|---|---|
| `wired` | Imported by production code. | `note` citing the PR/issue that wired it (e.g. `Wired by #1020 (closes #954)`). |
| `prototype-only` | Not imported yet; an integration is planned. | `issue` (`"#1111"`, the integration issue) or `removeAfter`. |
| `deprecated` | Not imported, no integration owner; will be deleted. | `removeAfter` (`YYYY-MM-DD`). |

CLI entrypoints can use `"entrypoint": true` with `wired`, because they are
executed directly rather than imported.

## What the gate enforces

- An unreferenced module without an entry fails.
- A `prototype-only` or `deprecated` module that becomes imported fails until
  its state is `wired` and its `note` cites the integration.
- A `wired` module that loses its last import fails.
- A `deprecated` module still in the tree after `removeAfter` fails: delete it.
- An entry for a file that no longer exists fails.

"Imported" means imported by a production source under `src/` or `server/`
that is not itself registered as `prototype-only` or `deprecated`. One
prototype importing another wires neither. Tests (`*.test.*`, `*.spec.*`,
`server/tests/`), type declarations and scripts are not production wiring.
For example, `src/lib/vkManifest.js` is used by `scripts/vk-rotate.mjs` but
is still `prototype-only`.

## How imports are recognised

The scan follows `import … from`, `export … from`, side-effect `import '…'`,
`import('…')`, `require('…')` and `new URL('…', import.meta.url)` (workers and
assets), relative or through the `@/` alias. A specifier matches its
bundler-style variants: `./x.js` also matches `x.ts`/`x.tsx`, `./x.jsx` also
matches `x.tsx`, and an extensionless `./x` matches `x.{ts,tsx,js,jsx,mjs}`
and `x/index.*`.

### Manual review: computed dynamic imports

An `import()` whose argument is not a string literal cannot be resolved
statically. `npm run check:prototypes` reports how many such sites exist, and
`node scripts/check-prototypes.mjs --dynamic` lists them. When the list
changes, check each new site by hand. If it can load a module under
`src/lib/` or `server/db/`, mark that module `wired` with a note naming the
site. Reviewed sites:

| Site | Loads | Result |
|---|---|---|
| `src/lib/workerSandbox.ts` (worker bootstrap source) | The worker script URL passed to the sandbox at runtime | No registry module. |

## Lifecycle

1. **New prototype**: add `{"state":"prototype-only","issue":"#NNNN","note":"why it is retained"}`.
   Without an integration issue, give a `removeAfter` date instead.
2. **Integration merged**: change the state to `wired` and cite the PR/issue in `note`.
3. **No owner**: set `deprecated` with a `removeAfter` date at least one
   release away. Link the issue that decided it.
4. **After `removeAfter`**: delete the module, its tests and its registry entry
   in one PR, and add a `CHANGES.md` entry. For CODEOWNERS-protected paths
   (security, ZK, contracts), follow `docs/review-policy.md`. Before merging,
   confirm that `rg <module>` over `src/`, `server/` and `test/` finds nothing
   and that `npm run perf:budget` shows no bundle growth.

To keep a deprecated module, reopen or file its integration issue and move
it back to `prototype-only` with that `issue` before its `removeAfter` date.
