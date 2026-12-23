#!/usr/bin/env node
// #863 — Contract-spec hash pin gate.
//
// Reads contract-spec-pins.json and fails when any pinned lib.rs has drifted
// from its recorded sha256. Run this after a contract edit to detect that
// bindings also need to be regenerated.
//
// Usage: node scripts/check-contract-spec-pins.js [--update]
//   --update  Recompute and overwrite all hashes in contract-spec-pins.json.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const PINS_FILE = join(ROOT, 'contract-spec-pins.json');
const UPDATE = process.argv.includes('--update');

const pinsDoc = JSON.parse(readFileSync(PINS_FILE, 'utf8'));
const pins = pinsDoc.pins;

let failures = 0;

for (const pin of pins) {
  const srcPath = join(ROOT, pin.source);
  let actual;
  try {
    actual = createHash('sha256').update(readFileSync(srcPath)).digest('hex');
  } catch (err) {
    console.error(`[spec-pins] ✗ ${pin.source}: cannot read file — ${err.message}`);
    failures++;
    continue;
  }

  if (UPDATE) {
    pin.sha256 = actual;
    pin.reviewed = new Date().toISOString().slice(0, 10);
    console.log(`[spec-pins] updated ${pin.crate}: ${actual}`);
    continue;
  }

  if (actual === pin.sha256) {
    console.log(`[spec-pins] ✓ ${pin.crate}`);
  } else {
    console.error(`[spec-pins] ✗ ${pin.crate} (${pin.source})`);
    console.error(`  pinned:  ${pin.sha256}`);
    console.error(`  actual:  ${actual}`);
    console.error(`  Run \`npm run contract:spec:pin\` to update, then also run`);
    console.error(`  \`npm run bindings:soroban\` to regenerate bindings.`);
    failures++;
  }
}

if (UPDATE) {
  writeFileSync(PINS_FILE, JSON.stringify(pinsDoc, null, 2) + '\n');
  console.log(`[spec-pins] contract-spec-pins.json updated`);
  process.exit(0);
}

if (failures > 0) {
  console.error(`\n[spec-pins] ${failures} contract source(s) have drifted from their pins.`);
  process.exit(1);
}

console.log('[spec-pins] all contract sources match their pins');
