-- Fixture: seed order rows whose on-chain lock positions should be backfilled
-- into last_eth_block / last_soroban_ledger by 011_order_ledger_cursors.
--
-- This file is loaded by migration-rollback-data.test.ts BEFORE 011 is applied
-- so the test can verify the backfill UPDATE produces the expected values, and
-- then verify that the documented rollback SQL drops those columns cleanly.

-- Ethereum src-lock order: src_lock_block=4200, dst_lock_block=NULL
-- Expected backfill: last_eth_block = 4200
INSERT INTO orders (
    public_id, direction, status, hashlock,
    src_chain, src_address, src_asset, src_amount, src_safety_deposit,
    src_lock_block,
    dst_chain, dst_address, dst_asset, dst_amount,
    created_at, updated_at
) VALUES (
    'wf_0x' || LPAD('a1', 64, '0'),
    'eth_to_xlm', 'src_locked',
    '0x' || LPAD('a1', 64, '0'),
    'ethereum', '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'native', '1000000000000000000', '1000000000000000',
    4200,
    'stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422', 'native', '100000000',
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT),
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT)
);

-- Stellar src-lock order: src_lock_block=990, dst_lock_block=NULL
-- Expected backfill: last_soroban_ledger = 990
INSERT INTO orders (
    public_id, direction, status, hashlock,
    src_chain, src_address, src_asset, src_amount, src_safety_deposit,
    src_lock_block,
    dst_chain, dst_address, dst_asset, dst_amount,
    created_at, updated_at
) VALUES (
    'wf_0x' || LPAD('b2', 64, '0'),
    'xlm_to_eth', 'src_locked',
    '0x' || LPAD('b2', 64, '0'),
    'stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422', 'native', '100000000', '100000',
    990,
    'ethereum', '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 'native', '1000000000000000000',
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT),
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT)
);

-- Ethereum dst-lock order: src_lock_block=NULL, dst_lock_block=5100
-- Expected backfill: last_eth_block = 5100
INSERT INTO orders (
    public_id, direction, status, hashlock,
    src_chain, src_address, src_asset, src_amount, src_safety_deposit,
    dst_lock_block,
    dst_chain, dst_address, dst_asset, dst_amount,
    created_at, updated_at
) VALUES (
    'wf_0x' || LPAD('c3', 64, '0'),
    'xlm_to_eth', 'dst_locked',
    '0x' || LPAD('c3', 64, '0'),
    'stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422', 'native', '100000000', '100000',
    5100,
    'ethereum', '0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC', 'native', '1000000000000000000',
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT),
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT)
);

-- Announced order with no locks: last_eth_block / last_soroban_ledger must stay NULL
INSERT INTO orders (
    public_id, direction, status, hashlock,
    src_chain, src_address, src_asset, src_amount, src_safety_deposit,
    dst_chain, dst_address, dst_asset, dst_amount,
    created_at, updated_at
) VALUES (
    'wf_0x' || LPAD('d4', 64, '0'),
    'eth_to_xlm', 'announced',
    '0x' || LPAD('d4', 64, '0'),
    'ethereum', '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD', 'native', '500000000000000000', '500000000000000',
    NULL,
    'stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422', 'native', '50000000',
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT),
    CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT)
);
