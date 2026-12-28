-- Migration: 012_chain_cursor_source (Postgres)
-- Extends chain_cursors with a `source` column so event-ingestion checkpoints
-- are tracked per (chain, source) pair rather than per chain alone.
--
-- See 012_chain_cursor_source.sql for the SQLite variant and the full
-- migration rationale.

-- Step 1: Add the source column.
ALTER TABLE chain_cursors ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';

-- Step 2: Drop the old single-column primary key and add a composite one.
ALTER TABLE chain_cursors DROP CONSTRAINT IF EXISTS chain_cursors_pkey;
ALTER TABLE chain_cursors ADD PRIMARY KEY (chain, source);

-- Step 3: Index on source alone for lookups by source across chains.
CREATE INDEX IF NOT EXISTS idx_chain_cursors_source ON chain_cursors (source);
