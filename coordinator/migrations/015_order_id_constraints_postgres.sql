-- #1264: canonical order ID constraints — Postgres counterpart.
--
-- Adds CHECK constraints on orders.public_id (wf_0x<64 lowercase hex>) and
-- orders.hashlock (0x<64 hex>) so a bad merge or a caller bug can never insert
-- a malformed order identifier.  Guarded by pg_constraint lookups so the
-- migration is idempotent on already-upgraded databases.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'orders_public_id_canonical'
    ) THEN
        ALTER TABLE orders ADD CONSTRAINT orders_public_id_canonical
            CHECK (public_id ~ '^wf_0x[0-9a-f]{64}$');
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'orders_hashlock_canonical'
    ) THEN
        ALTER TABLE orders ADD CONSTRAINT orders_hashlock_canonical
            CHECK (hashlock ~ '^0x[0-9a-fA-F]{64}$');
    END IF;
END
$$;
