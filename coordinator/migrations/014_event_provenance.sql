-- #1265: event provenance — record on-chain origin of every claimed event.
--
-- Extends processed_events (from 013_replay_safety) with provenance columns so
-- each durable idempotence key carries the on-chain position where the event
-- was first observed.  This lets operators trace a dedup key back to its
-- originating block / ledger / slot, transaction, and contract.
--
-- Columns added:
--   block_position  — on-chain position (block number / ledger / slot)
--   tx_hash         — the transaction hash that emitted the event
--   contract_address — the HTLC contract address that emitted it (NULL for Solana)
--   log_index       — log index within the transaction (ETH/Soroban only; NULL for Solana)
--
-- SQLite cannot ALTER TABLE to add columns without a rebuild, so fresh
-- databases get these columns from schema.sql and existing databases must
-- be rebuilt (the coordinator DB is a rebuildable cache of on-chain reality).
-- See the NOTE on table rebuilds in 013_replay_safety.sql.

ALTER TABLE processed_events ADD COLUMN block_position INTEGER;
ALTER TABLE processed_events ADD COLUMN tx_hash TEXT;
ALTER TABLE processed_events ADD COLUMN contract_address TEXT;
ALTER TABLE processed_events ADD COLUMN log_index INTEGER;

CREATE INDEX IF NOT EXISTS idx_processed_events_block ON processed_events (block_position)
    WHERE block_position IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_processed_events_tx ON processed_events (tx_hash)
    WHERE tx_hash IS NOT NULL;
