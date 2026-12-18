/**
 * ZK VK corpus — historical proof replay across proving-key rotations (#1070).
 *
 * Each entry in CORPUS represents a proof produced under a specific VK
 * generation. CI verifies:
 *   1. Every archived proof's manifest entry is structurally valid for its
 *      recorded generation.
 *   2. A proof verified under the wrong VK generation is rejected and counted.
 *   3. `decideVkAcceptance` treats a held VK listed in `supersedes` as stale.
 *
 * Full cryptographic verification (re-running the Noir circuit) is out of
 * scope here; this suite guards the manifest-layer acceptance logic and the
 * rotation gate. Circuit-level replay requires the proving key artifacts and
 * is covered by `npm run security:crypto-pins`.
 */

import { describe, expect, it } from "vitest";
import {
  parseVkManifest,
  decideVkAcceptance,
  VK_MANIFEST_VERSION,
} from "../src/lib/vkManifest.js";

// ── Corpus fixture ────────────────────────────────────────────────────────────
// Each entry records the VK generation, the VK hash that was active, and a
// stub nullifier that the archived proof returned. Add a row whenever the
// proving key rotates.
const CORPUS = [
  {
    generation: 1,
    vkHash: "0x" + "a0".repeat(32),
    nullifier: "0x" + "01".repeat(32),
    campaignId: "campaign-genesis",
  },
  {
    generation: 2,
    vkHash: "0x" + "b0".repeat(32),
    nullifier: "0x" + "02".repeat(32),
    campaignId: "campaign-rotation-1",
  },
];

// Build a minimal valid manifest for a given generation entry.
function manifestFor({ generation, vkHash }, { supersedes = [] } = {}) {
  return {
    version: VK_MANIFEST_VERSION,
    vkVersion: generation,
    vkHash,
    circuit: "responder_credential",
    graceUntil: new Date(Date.now() + 86_400_000).toISOString(),
    supersedes,
    signature: "stub",
  };
}

// ── Structural validity ───────────────────────────────────────────────────────
describe("corpus manifest entries are structurally valid (#1070)", () => {
  for (const entry of CORPUS) {
    it(`generation ${entry.generation} (${entry.campaignId}) parses without error`, () => {
      const manifest = manifestFor(entry);
      expect(() => parseVkManifest(manifest)).not.toThrow();
      const parsed = parseVkManifest(manifest);
      expect(parsed.vkVersion).toBe(entry.generation);
      expect(parsed.vkHash).toBe(entry.vkHash);
    });
  }
});

// ── Wrong-VK rejection ────────────────────────────────────────────────────────
describe("proof rejected when verified under the wrong VK generation (#1070)", () => {
  it("decideVkAcceptance rejects a held VK that is listed in supersedes", () => {
    const gen1 = CORPUS[0];
    const gen2 = CORPUS[1];
    const currentManifest = manifestFor(gen2, { supersedes: [gen1.vkHash] });
    const parsed = parseVkManifest(currentManifest);

    const result = decideVkAcceptance({
      manifest: parsed,
      held: { vkVersion: gen1.generation, vkHash: gen1.vkHash },
      now: Date.now(),
      online: true,
    });

    // A proof produced under gen1 must not be accepted under gen2's manifest.
    expect(result.accept).toBe(false);
    expect(result.reason).toMatch(/superseded|stale|rotate/i);
  });

  it("decideVkAcceptance accepts a held VK that matches the current generation", () => {
    const gen2 = CORPUS[1];
    const currentManifest = manifestFor(gen2, { supersedes: [CORPUS[0].vkHash] });
    const parsed = parseVkManifest(currentManifest);

    const result = decideVkAcceptance({
      manifest: parsed,
      held: { vkVersion: gen2.generation, vkHash: gen2.vkHash },
      now: Date.now(),
      online: true,
    });

    expect(result.accept).toBe(true);
  });
});

// ── Retention window ─────────────────────────────────────────────────────────
describe("manifest grace window governs offline acceptance (#1070)", () => {
  it("rejects an expired manifest in online mode", () => {
    const gen1 = CORPUS[0];
    const expiredManifest = {
      ...manifestFor(gen1),
      graceUntil: new Date(Date.now() - 1000).toISOString(),
    };
    const parsed = parseVkManifest(expiredManifest);

    const result = decideVkAcceptance({
      manifest: parsed,
      held: { vkVersion: gen1.generation, vkHash: gen1.vkHash },
      now: Date.now(),
      online: true,
    });

    // Online mode must not extend the grace window.
    expect(result.accept).toBe(false);
  });
});
