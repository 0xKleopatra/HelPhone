#!/usr/bin/env node
/**
 * ISP-023 indexer load harness.
 *
 * Replays synthetic or checked-in XDR-like event fixtures at a configurable
 * rate. This script is infrastructure for later measurement. Running it is a
 * follow-up verification step; this implementation pass does not claim the
 * 500 events/s or p99 targets.
 *
 * Usage:
 *   node scripts/indexer-load-harness.mjs --rate 500 --seconds 10 --fixture fixtures/indexer/soroban-events.json
 */

import { readFileSync, existsSync } from "node:fs";
import { persistLedgerBatch, groupEventsByLedger } from "../server/indexer/batchPersist.ts";
import { BoundedLedgerQueue, shouldPausePolling } from "../server/indexer/boundedQueue.ts";
import { parseMultiContractEvents } from "../server/indexer/eventIdentity.ts";

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const rate = Number(arg("rate", "50"));
const seconds = Number(arg("seconds", "2"));
const fixturePath = arg("fixture", "fixtures/indexer/soroban-events.json");
const poolPressure = Number(arg("pool-pressure", "0.2"));
const redisDown = process.argv.includes("--redis-down");

function loadFixture() {
  if (existsSync(fixturePath)) {
    return JSON.parse(readFileSync(fixturePath, "utf8"));
  }
  return {
    contracts: {
      helphone_dao: "CDAO",
      aegis_vault: "CAEGIS",
      emergency_vault: "CEMERG",
      maintainer_vault: "CMAINT",
    },
    events: Array.from({ length: 20 }, (_, i) => ({
      ledgerSequence: 100 + Math.floor(i / 4),
      transactionHash: `tx-${Math.floor(i / 4)}`,
      eventIndex: i % 4,
      contractId: ["CDAO", "CAEGIS", "CEMERG", "CMAINT"][i % 4],
      topics: [["grant_cascade", "dao_grant_released", "incident_payout", "maintainer_fee"][i % 4]],
      data: { proposal_id: 1 },
    })),
  };
}

async function main() {
  const fixture = loadFixture();
  const parsed = parseMultiContractEvents(fixture.events, fixture.contracts);
  const queue = new BoundedLedgerQueue(Number(process.env.INDEXER_MAX_QUEUE) || 1000);
  const memory = [];
  const client = {
    async query(sql, params) {
      memory.push({ sql, params });
      return { rows: [], rowCount: Array.isArray(params?.[0]) ? params[0].length : 0 };
    },
  };

  const started = Date.now();
  let emitted = 0;
  const target = Math.max(1, Math.floor(rate * seconds));
  while (emitted < target) {
    const pause = shouldPausePolling({
      queueDepth: queue.depth,
      maxQueue: queue.maxQueue,
      poolUtilization: poolPressure,
      streamerLagMs: redisDown ? 45_000 : 0,
    });
    if (pause.paused) {
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }
    const event = parsed[emitted % parsed.length];
    queue.enqueue(Number(event.ledgerSequence ?? event.ledgerSeq), event);
    emitted += 1;
    if (emitted % Math.max(1, Math.floor(rate / 10)) === 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const drained = [];
  while (queue.depth) drained.push(queue.dequeue().payload);
  const groups = groupEventsByLedger(
    drained.map((event) => ({
      eventType: String(event.topics?.[0] ?? "unknown"),
      contractId: event.contractId,
      ledgerSeq: Number(event.ledgerSequence ?? event.ledgerSeq),
      txHash: event.transactionHash ?? event.txHash,
      eventIndex: event.eventIndex,
      topics: event.topics,
      data: event.data,
    })),
  );
  for (const events of groups.values()) {
    await persistLedgerBatch(client, events);
  }

  const elapsedMs = Date.now() - started;
  console.log(
    JSON.stringify(
      {
        note: "Harness completed a dry persistence pass. Targets are not claimed.",
        rate,
        seconds,
        emitted,
        ledgers: groups.size,
        queries: memory.length,
        elapsedMs,
        redisDown,
        pendingTargets: {
          eventsPerSecond: 500,
          durationMinutes: 30,
          p99InsertMs: 500,
          streamerLagSeconds: 10,
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
