-- #1266: retention-aware indexes — support archival and stale-cleanup queries.
--
-- Adds indexes that the archival policy and stale-cleanup service rely on:
--
--   idx_orders_stale_cleanup   — supports findStaleAnnounced():
--       WHERE status = 'announced' AND archived_at IS NULL AND created_at < ?
--   idx_orders_archived        — supports listing/reactivating archived orders:
--       WHERE archived_at IS NOT NULL
--   idx_orders_non_terminal_active — supports findNonTerminalSample():
--       WHERE archived_at IS NULL AND status NOT IN (terminal statuses)
--       ORDER BY updated_at DESC
--
-- All three are partial indexes (WHERE clause) so they stay small as the
-- active order set grows.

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
