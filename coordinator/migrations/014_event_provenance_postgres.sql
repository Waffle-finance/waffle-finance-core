-- #1265: event provenance — Postgres counterpart of 014_event_provenance.sql.
--
-- Postgres supports ALTER TABLE ADD COLUMN in-place, so no table rebuild is
-- needed.  Columns are added idempotently via IF NOT EXISTS guards where
-- possible; Postgres does not support IF NOT EXISTS on ADD COLUMN directly,
-- so we guard via information_schema checks.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'processed_events' AND column_name = 'block_position'
    ) THEN
        ALTER TABLE processed_events ADD COLUMN block_position BIGINT;
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'processed_events' AND column_name = 'tx_hash'
    ) THEN
        ALTER TABLE processed_events ADD COLUMN tx_hash TEXT;
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'processed_events' AND column_name = 'contract_address'
    ) THEN
        ALTER TABLE processed_events ADD COLUMN contract_address TEXT;
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'processed_events' AND column_name = 'log_index'
    ) THEN
        ALTER TABLE processed_events ADD COLUMN log_index BIGINT;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_processed_events_block ON processed_events (block_position)
    WHERE block_position IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_processed_events_tx ON processed_events (tx_hash)
    WHERE tx_hash IS NOT NULL;
