-- #1266: retention-aware indexes — Postgres counterpart of 016_retention_indexes.sql.
-- Same DDL syntax works on both engines for these partial indexes.

CREATE INDEX IF NOT EXISTS idx_orders_stale_cleanup
    ON orders (created_at)
    WHERE status = 'announced' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_archived
    ON orders (archived_at)
    WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_non_terminal_active
    ON orders (updated_at DESC)
    WHERE archived_at IS NULL
      AND status NOT IN ('completed', 'refunded', 'failed', 'cancelled', 'abandoned');
