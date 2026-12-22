-- WaffleFinance coordinator persistence schema.
-- This DB is treated as a CACHE — the source of truth is always the
-- on-chain state of the HTLC contracts on both chains. The coordinator
-- can rebuild this DB by re-reading events from both chains.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS orders (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Globally unique id used by clients. Canonical form: wf_0x<64 lowercase hex>.
    public_id             TEXT    NOT NULL UNIQUE
                          CHECK (length(public_id) = 70 AND substr(public_id, 1, 4) = 'wf_0x'),

    direction             TEXT    NOT NULL CHECK (direction IN ('eth_to_xlm', 'xlm_to_eth', 'eth_to_sol', 'sol_to_eth')),
    status                TEXT    NOT NULL CHECK (status IN ('announced', 'src_locked', 'dst_locked', 'secret_revealed', 'completed', 'refunded', 'failed', 'expired', 'cancelled', 'abandoned')),

    -- Cross-chain link.  Canonical form: 0x<64 hex chars>.
    hashlock              TEXT    NOT NULL CHECK (length(hashlock) = 66 AND substr(hashlock, 1, 2) = '0x'),    -- 0x-prefixed 32-byte hex.

    -- Source chain (where the user locks first).
    src_chain             TEXT    NOT NULL CHECK (src_chain IN ('ethereum', 'stellar', 'solana')),
    src_address           TEXT    NOT NULL,    -- user's address on src.
    src_asset             TEXT    NOT NULL,    -- "native" or contract id.
    src_amount            TEXT    NOT NULL,    -- decimal string (atomic units).
    src_safety_deposit    TEXT    NOT NULL,    -- decimal string.
    src_order_id          TEXT,                -- on-chain order id once locked.
    src_lock_tx           TEXT,
    src_lock_block        INTEGER,
    src_timelock          INTEGER,             -- unix seconds (absolute).

    -- Destination chain (where the user wants to receive).
    dst_chain             TEXT    NOT NULL CHECK (dst_chain IN ('ethereum', 'stellar', 'solana')),
    dst_address           TEXT    NOT NULL,
    dst_asset             TEXT    NOT NULL,
    dst_amount            TEXT    NOT NULL,
    dst_order_id          TEXT,
    dst_lock_tx           TEXT,
    dst_lock_block        INTEGER,
    dst_timelock          INTEGER,

    -- Secret tracking. preimage stays NULL until revealed.
    -- When encryption is enabled (SECRET_STORAGE_KEY is set), preimage holds
    -- a base64url-encoded AES-256-GCM blob instead of a raw hex string.
    -- The enc_version column tracks the storage format:
    --   NULL  → plaintext (legacy / encryption disabled)
    --   1     → AES-256-GCM encrypted blob (see coordinator/src/crypto/secret-cipher.ts)
    preimage              TEXT,
    -- NULL = plaintext (legacy / encryption disabled); 1 = AES-256-GCM blob.
    preimage_enc_version  INTEGER    CHECK (preimage_enc_version IS NULL OR preimage_enc_version = 1),
    secret_revealed_tx    TEXT,

    -- Resolver that filled the destination side (if any).
    resolver_address      TEXT,

    -- Per-order reconciler high-water marks (see 011_order_ledger_cursors.sql).
    -- These advance independently per chain as the reconciler processes events
    -- so each order's scan window is as narrow as possible.
    last_eth_block        INTEGER,
    last_soroban_ledger   INTEGER,
    last_solana_slot      INTEGER,

    -- Reason this order was cancelled or abandoned (see 012_order_cancellation.sql).
    cancellation_reason   TEXT,

    created_at            INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    -- #734: replay safety. Every mutation stamps updated_at from the wall clock,
    -- so it must never move backwards, and archived_at can only be set at or
    -- after creation. Without these the reconciler can observe updated_at
    -- regressing across a replay and stale-cleanup ordering silently breaks.
    updated_at            INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
                          CHECK (created_at > 0 AND updated_at >= created_at),
    archived_at           INTEGER
                          CHECK (archived_at IS NULL OR archived_at >= created_at)
);

CREATE INDEX IF NOT EXISTS idx_orders_hashlock         ON orders (hashlock);
CREATE INDEX IF NOT EXISTS idx_orders_src_address      ON orders (src_address);
CREATE INDEX IF NOT EXISTS idx_orders_dst_address      ON orders (dst_address);
CREATE INDEX IF NOT EXISTS idx_orders_status           ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_src_order_id     ON orders (src_chain, src_order_id);
CREATE INDEX IF NOT EXISTS idx_orders_dst_order_id     ON orders (dst_chain, dst_order_id);
CREATE INDEX IF NOT EXISTS idx_orders_public_id        ON orders (public_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at       ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_src_address_created_at ON orders (src_address, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_dst_address_created_at ON orders (dst_address, created_at DESC);

-- Cursor-based pagination indexes (see migrations/005_cursor_pagination.sql).
CREATE INDEX IF NOT EXISTS idx_orders_cursor_pagination ON orders (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_src_cursor ON orders (src_address, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_dst_cursor ON orders (dst_address, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_last_eth_block ON orders (last_eth_block) WHERE last_eth_block IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_last_soroban_ledger ON orders (last_soroban_ledger) WHERE last_soroban_ledger IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_last_solana_slot ON orders (last_solana_slot) WHERE last_solana_slot IS NOT NULL;

-- #1266: retention-aware indexes for archival and stale-cleanup queries.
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

-- Append-only trail of order lifecycle transitions.  One row is written per
-- observed transition, including explicit no-ops (see order_events_event_type).
--
-- #734: replay safety.  The reconciler re-reads overlapping windows on every
-- run, so this table receives the same logical event many times over a
-- process lifetime.  The rows are cheap and the trail is intentionally
-- append-only (never updated, never deleted), but event_type is constrained to
-- the closed set the repository actually emits so a typo or a bad merge cannot
-- silently poison the trail with unclassifiable rows.
CREATE TABLE IF NOT EXISTS order_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    event_type    TEXT    NOT NULL
                  CHECK (event_type IN (
                    'status.transitioned',  'status.no_op',
                    'src_lock.transitioned',  'src_lock.no_op',
                    'dst_lock.transitioned',  'dst_lock.no_op',
                    'secret_revealed.transitioned', 'secret_revealed.no_op',
                    'cancel.transitioned',    'cancel.no_op',
                    'abandon.transitioned',   'abandon.no_op',
                    'src_lock.rolled_back',   'dst_lock.rolled_back'
                  )),
    payload_json  TEXT    NOT NULL,
    created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    -- #734: a transition can never predate the order it belongs to.
    CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, created_at);

-- ── Processed-event ledger (replay idempotence) ──────────────────────────────
-- #734: durable idempotence keys for the reconciler.
--
-- `event-identity.ts` already reduces every chain event to a deterministic key
-- (`eth:OrderCreated:0x…:3`, `soroban:OrderClaimed:41200:0x…:0`,
-- `solana:OrderRefunded:<sig>`).  Before this table those keys lived only in
-- the per-run `EventSeenSet`, which is cleared at the start of every run and
-- lost entirely on restart — so a replayed window re-applied every event.
--
-- The PRIMARY KEY is the enforcement point: a second delivery of the same
-- event collides with an existing row and the INSERT is a storage-layer no-op.
-- This is deliberately a *unique constraint* rather than an application-level
-- "have I seen this?" check, because only the constraint survives a restart.
--
-- `order_id` is nullable: an event can be claimed before the matching order
-- row is located (unknown-hashlock events are still claimed so a later replay
-- does not re-derive them).  ON DELETE CASCADE keeps the ledger from
-- outgrowing the cache it describes when stale cleanup soft-deletes an order.
CREATE TABLE IF NOT EXISTS processed_events (
    event_key         TEXT    PRIMARY KEY,
    chain             TEXT    NOT NULL CHECK (chain IN ('ethereum', 'soroban', 'solana')),
    event_type        TEXT    NOT NULL
                      CHECK (event_type IN ('OrderCreated', 'OrderClaimed', 'OrderRefunded')),
    order_id          INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    -- #1265: event provenance — on-chain origin of the claimed event.
    block_position    INTEGER,
    tx_hash           TEXT,
    contract_address  TEXT,
    log_index         INTEGER,
    created_at        INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS idx_processed_events_order ON processed_events (order_id)
    WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS resolver_heartbeats (
    address     TEXT PRIMARY KEY,
    chain       TEXT NOT NULL CHECK (chain IN ('ethereum', 'stellar')),
    last_seen   INTEGER NOT NULL
);

-- Schema migration history.
-- Each row records one logical migration that has been applied to this database.
-- For SQLite the coordinator applies all migrations atomically via schema.sql;
-- rows are seeded at first open with duration_ms = 0.  Subsequent opens are
-- idempotent (INSERT OR IGNORE).  Querying this table via queryMigrations()
-- lets operators confirm which migrations are present.
CREATE TABLE IF NOT EXISTS schema_migrations (
    migration   TEXT    PRIMARY KEY,
    applied_at  INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL
);


-- ── Audit log ─────────────────────────────────────────────────────────────────
-- Durable, append-only record of order lifecycle transitions and recovery
-- actions.  Rows are never updated or deleted.
-- See coordinator/src/audit/audit-log.ts for the full type contract.

CREATE TABLE IF NOT EXISTS audit_log (
    id             INTEGER  PRIMARY KEY AUTOINCREMENT,
    schema_version INTEGER  NOT NULL DEFAULT 1,
    event_type     TEXT     NOT NULL,
    order_id       TEXT,
    request_id     TEXT,
    payload_json   TEXT     NOT NULL,
    created_at     INTEGER  NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);

CREATE INDEX IF NOT EXISTS idx_audit_log_order_id
    ON audit_log (order_id, id ASC)
    WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_log_id_asc
    ON audit_log (id ASC);

CREATE INDEX IF NOT EXISTS idx_audit_log_event_type
    ON audit_log (event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_created_at
    ON audit_log (created_at DESC);

-- ── Chain cursors ─────────────────────────────────────────────────────────────
-- Tracks the last fully-processed block/ledger/slot per (chain, source) pair
-- so the reconciler can compute the exact gap between "last seen" and "current
-- tip" after a restart.  Each event source (contract address / program ID /
-- contract ID) on a chain owns its own checkpoint; ingestion is idempotent per
-- (chain, source) because advancing a cursor to a position <= the stored value
-- is a no-op.
--
-- `position` uses the native unit for each chain:
--   ethereum → block number
--   stellar  → ledger sequence number
--   solana   → slot number
-- `source` identifies the event source on that chain:
--   ethereum  -> HTLC escrow contract address (0x-prefixed)
--   stellar   -> Soroban HTLC contract ID
--   solana    -> HTLC program ID (base-58 public key)
-- A missing row means the reconciler has never run for that (chain, source).
CREATE TABLE IF NOT EXISTS chain_cursors (
    chain       TEXT    NOT NULL CHECK (chain IN ('ethereum', 'stellar', 'solana')),
    source      TEXT    NOT NULL DEFAULT '',
    position    INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (chain, source)
);

-- ── Soroban listener checkpoints ──────────────────────────────────────────────
-- Durable checkpoint for the Soroban event listener so ingestion can resume
-- safely after a restart, redeploy, or temporary RPC inconsistency without
-- reprocessing from scratch or skipping a missed ledger range.
-- See migrations/010_soroban_checkpoints.sql for the full column contract.
--   contract_id       the Soroban HTLC contract the checkpoint belongs to.
--   last_safe_ledger  highest fully-processed ledger; advances forward only.
--   effective_cursor  opaque Soroban RPC pagination cursor, or NULL after a reset.
--   recovery_marker   'clean' | 'pending_replay' | 'recovering' — drives replay.
--   updated_at        unix timestamp (seconds) of the last checkpoint write.
CREATE TABLE IF NOT EXISTS soroban_checkpoints (
    contract_id      TEXT    PRIMARY KEY,
    last_safe_ledger INTEGER NOT NULL DEFAULT 0,
    effective_cursor TEXT,
    recovery_marker  TEXT    NOT NULL DEFAULT 'clean'
                     CHECK (recovery_marker IN ('clean', 'pending_replay', 'recovering')),
    updated_at       INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);

