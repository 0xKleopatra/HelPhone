#!/usr/bin/env node
// #863 — Soroban bindings drift guard.
//
// Regenerates src/generated/soroban-bindings.ts into a temp directory and
// diffs it against the checked-in copy. Fails CI when they diverge so a
// contract change without regenerated bindings is caught before merge.
//
// Usage: node scripts/check-soroban-bindings.js [--update]
//   --update  Write the regenerated output over the checked-in file and exit 0.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBindingManifest, renderBindings } from './generate-soroban-bindings.js';

const UPDATE = process.argv.includes('--update');
const CHECKED_IN = join(process.cwd(), 'src', 'generated', 'soroban-bindings.ts');

const manifest = buildBindingManifest();
const generated = renderBindings(manifest);

if (UPDATE) {
  writeFileSync(CHECKED_IN, generated);
  console.log('[bindings:check] updated src/generated/soroban-bindings.ts');
  process.exit(0);
}

const checkedIn = readFileSync(CHECKED_IN, 'utf8');

if (generated === checkedIn) {
  console.log('[bindings:check] ✓ src/generated/soroban-bindings.ts is up to date');
  process.exit(0);
}

// Write both to a temp dir so the diff is easy to read in CI logs.
const tmp = mkdtempSync(join(tmpdir(), 'soroban-bindings-'));
const generatedPath = join(tmp, 'generated.ts');
const checkedInPath = join(tmp, 'checked-in.ts');
writeFileSync(generatedPath, generated);
writeFileSync(checkedInPath, checkedIn);

import { spawnSync } from 'node:child_process';
const diff = spawnSync('diff', ['-u', checkedInPath, generatedPath], { encoding: 'utf8' });
rmSync(tmp, { recursive: true, force: true });

console.error('[bindings:check] ✗ src/generated/soroban-bindings.ts is out of date.');
console.error('  Run `npm run bindings:soroban` to regenerate, then commit the result.');
if (diff.stdout) console.error('\n' + diff.stdout.slice(0, 4000));
process.exit(1);
