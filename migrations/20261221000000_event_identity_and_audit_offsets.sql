-- ISP-021 / ISP-023: stable event identity, durable audit offsets, partition registry.
-- Append-only. Does not recreate existing tables or drop data.

CREATE UNIQUE INDEX IF NOT EXISTS idx_event_index_identity
    ON event_index (ledger_seq, tx_hash, event_index);

CREATE TABLE IF NOT EXISTS audit_stream_offsets (
    consumer_id TEXT PRIMARY KEY,
    last_ledger BIGINT NOT NULL DEFAULT 0,
    last_tx_hash TEXT,
    last_event_index INT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS event_index_partition_registry (
    partition_name TEXT PRIMARY KEY,
    range_start TIMESTAMPTZ NOT NULL,
    range_end TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS footprint_invalidation_log (
    id BIGSERIAL PRIMARY KEY,
    contract_id TEXT NOT NULL,
    epoch BIGINT NOT NULL,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_footprint_invalidation_contract
    ON footprint_invalidation_log (contract_id, epoch DESC);
