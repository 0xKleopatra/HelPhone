import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { identifyCascadeHop, reconcileCascadeStatus, cascadeError } from "../src/lib/grantCascade.ts";
import { parseMultiContractEvents, eventIdentityKey } from "../server/indexer/eventIdentity.ts";
import { requireCascadeContractIds } from "../src/lib/env.ts";
import { buildBindingManifest } from "../scripts/generate-soroban-bindings.js";

describe("ISP-021 cascade authorization and history", () => {
  it("identifies the failing hop from contract error text", () => {
    expect(identifyCascadeHop(new Error("aegis_vault UnauthorizedDao"))).toBe("aegis_vault");
    expect(identifyCascadeHop(new Error("emergency_vault AlreadyDisbursed"))).toBe("emergency_vault");
    expect(cascadeError(7, new Error("maintainer_vault collect_fee failed")).hop).toBe("maintainer_vault");
  });

  it("does not treat submission as disbursement", () => {
    expect(reconcileCascadeStatus([{ topics: ["grant_cascade"] }])).toBe("executing");
    expect(reconcileCascadeStatus([{ topics: ["dao_grant_released"] }])).toBe("released");
    expect(reconcileCascadeStatus([{ topics: ["incident_payout"] }])).toBe("disbursed");
  });

  it("parses multi-contract events by identity rather than order", () => {
    const events = parseMultiContractEvents([
      { ledgerSequence: 9, transactionHash: "abc", eventIndex: 1, contractId: "CB", topics: ["dao_grant_released"] },
      { ledgerSequence: 9, transactionHash: "abc", eventIndex: 0, contractId: "CA", topics: ["grant_cascade"] },
      { ledgerSequence: 9, transactionHash: "abc", eventIndex: 0, contractId: "CA", topics: ["grant_cascade"] },
    ]);
    expect(events).toHaveLength(2);
    expect(eventIdentityKey(events[0])).toBe("9:abc:1");
  });

  it("fails closed when cascade contract IDs are missing", () => {
    expect(() => requireCascadeContractIds({})).toThrow(/missing/);
  });

  it("builds a deterministic four-crate binding manifest", () => {
    const manifest = buildBindingManifest();
    const names = manifest.map((c) => c.crateName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names).toEqual(expect.arrayContaining(["aegis_vault", "emergency_vault", "helphone_dao", "maintainer_vault"]));
    const dao = manifest.find((c) => c.crateName === "helphone_dao");
    expect(dao.functions.some((fn) => fn.name === "execute_grant_cascade")).toBe(true);
  });

  it("binds cascade payout args to an attached maintainer grant", () => {
    const source = readFileSync(new URL("../contracts/helphone_dao/src/lib.rs", import.meta.url), "utf8");
    expect(source).toMatch(/sustainability::get_grant\(&env, proposal_id\)/);
    expect(source).toMatch(/grant\.maintainer != recipient/);
    expect(source).toMatch(/grant\.amount != amount/);
  });

  it("keeps sustainability and cascade payout rails mutually exclusive", () => {
    const source = readFileSync(new URL("../contracts/helphone_dao/src/lib.rs", import.meta.url), "utf8");
    expect(source).toMatch(/CascadeIntent\(proposal_id\)/);
    expect(source).toMatch(/GrantAlreadyDisbursed/);
    expect(source).toMatch(/get_emergency_vault/);
    expect(source).toMatch(/get_maintainer_vault/);
  });
});
