import { describe, expect, it } from "vitest";
import {
  ContractEventStreamer,
  InMemoryAuditSink,
  normalizeContractEvent,
  checkpointKey,
  buildOrphanedCompensator,
  canReleaseAid,
} from "../server/indexer/auditStreamer.js";

describe("audit event streamer", () => {
  it("normalizes contract event payloads", () => {
    const event = normalizeContractEvent({
      pagingToken: "123",
      ledger: 42,
      contractId: "CAEGIS",
      topic: "aid_claimed",
      transactionHash: "tx",
      value: { recipient: "G..." },
    }, { observedAt: "2026-01-01T00:00:00Z" });

    expect(event.id).toBe("123");
    expect(event.type).toBe("aid_claimed");
    expect(event.payload).toEqual({ recipient: "G..." });
  });

  it("deduplicates events and advances the cursor", async () => {
    const sink = new InMemoryAuditSink();
    const streamer = new ContractEventStreamer({
      sink,
      fetchEvents: async ({ cursor }) => ({
        cursor: "batch-end",
        events: [
          { pagingToken: cursor ? "2" : "1", topic: "created", payload: { n: 1 } },
          { pagingToken: cursor ? "2" : "1", topic: "created", payload: { n: 1 } },
        ],
      }),
    });

    expect(await streamer.poll()).toEqual({ appended: 1, cursor: "batch-end" });
    expect(await streamer.poll()).toEqual({ appended: 1, cursor: "batch-end" });
    expect(sink.latest()).toHaveLength(2);
  });
});

describe("exactly-once finalized audit rows (#1072)", () => {
  it("checkpointKey produces identical strings for the same triple", () => {
    const ctx = { ledgerHash: "abc123", checkpointSeq: 42, eventId: "evt-1" };
    expect(checkpointKey(ctx)).toBe(checkpointKey(ctx));
    expect(checkpointKey(ctx)).toBe("finalized:abc123:42:evt-1");
  });

  it("checkpointKey rejects incomplete inputs", () => {
    expect(() => checkpointKey({ ledgerHash: "h", checkpointSeq: 1, eventId: "" })).toThrow();
    expect(() => checkpointKey({ ledgerHash: "", checkpointSeq: 1, eventId: "e" })).toThrow();
    expect(() => checkpointKey({ ledgerHash: "h", eventId: "e" })).toThrow();
  });

  it("replay produces zero duplicate finalized rows", async () => {
    const sink = new InMemoryAuditSink();
    const ctx = { ledgerHash: "hash-a", checkpointSeq: 10, eventId: "ev-1" };
    const key = checkpointKey(ctx);

    // Simulate two replays of the same finalized row.
    const row = normalizeContractEvent({ id: key, topic: "finalized", payload: ctx });
    const appended1 = await sink.append(row);
    const appended2 = await sink.append(row);

    expect(appended1).toBe(true);
    expect(appended2).toBe(false); // duplicate rejected
    expect(sink.latest()).toHaveLength(1);
  });

  it("orphaned checkpoint produces exactly one compensating row", async () => {
    const sink = new InMemoryAuditSink();
    const ctx = { ledger: 812341, ledgerHash: "hash-b", checkpointSeq: 5 };
    const originalKey = checkpointKey({ ...ctx, eventId: "orig-1" });

    const original = normalizeContractEvent({ id: originalKey, topic: "finalized", payload: ctx });
    await sink.append(original);

    const compensator = buildOrphanedCompensator(originalKey, ctx);
    const appended = await sink.append(compensator);

    expect(appended).toBe(true);
    expect(compensator.type).toBe("checkpoint.orphaned");
    expect(compensator.payload.originalRowId).toBe(originalKey);
    // Original is preserved (append-only ledger).
    expect(sink.latest()).toHaveLength(2);
  });

  it("aid release is blocked for pending and closed tiers", () => {
    expect(canReleaseAid("pending")).toBe(false);
    expect(canReleaseAid("closed")).toBe(false);
    expect(canReleaseAid("finalized")).toBe(true);
    expect(canReleaseAid("orphaned")).toBe(false);
  });
});
