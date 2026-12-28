-- Migration: 012_chain_cursor_source
-- Extends chain_cursors with a `source` column so event-ingestion checkpoints
-- are tracked per (chain, source) pair rather than per chain alone.
--
-- Previously, chain_cursors was keyed only by `chain`, which meant multiple
-- contracts on the same chain (e.g. two different HTLC escrow addresses on
-- Ethereum) would share a single cursor.  That is incorrect: each contract
-- has its own event stream and must track its own ingestion position.
--
-- `source` identifies the event source on that chain:
--   ethereum  -> HTLC escrow contract address (0x-prefixed)
--   stellar   -> Soroban HTLC contract ID
--   solana    -> HTLC program ID (base-58 public key)
--
-- The primary key becomes (chain, source) so each listener owns its own
-- checkpoint and can resume ingestion independently without clobbering
-- another source's position.
--
-- Migration strategy:
--   SQLite: table rebuild (SQLite cannot ALTER a PRIMARY KEY).
--   Postgres: ALTER TABLE ADD COLUMN + DROP CONSTRAINT + ADD CONSTRAINT.

-- ── SQLite ─────────────────────────────────────────────────────────────────

-- Step 1: Create the new table with the composite primary key.
CREATE TABLE IF NOT EXISTS chain_cursors_new (
    chain       TEXT    NOT NULL CHECK (chain IN ('ethereum', 'stellar', 'solana')),
    source      TEXT    NOT NULL,
    position    BIGINT  NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chain, source)
);

-- Step 2: Copy existing rows, using a placeholder source for legacy data.
-- Legacy rows (chain-only) get source = '' so they remain queryable.
INSERT INTO chain_cursors_new (chain, source, position, updated_at)
SELECT chain, '', position, updated_at FROM chain_cursors;

-- Step 3: Drop the old table and rename.
DROP TABLE chain_cursors;
ALTER TABLE chain_cursors_new RENAME TO chain_cursors;

-- ── Indexes ────────────────────────────────────────────────────────────────

-- Index on source alone for lookups by source across chains.
CREATE INDEX IF NOT EXISTS idx_chain_cursors_source ON chain_cursors (source);

-- ── Postgres ───────────────────────────────────────────────────────────────

-- See 012_chain_cursor_source_postgres.sql for the Postgres variant.
