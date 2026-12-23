-- Fixture: seed processed_events rows WITH provenance columns (post-014) so
-- the rollback test can verify that dropping those columns (rolling back 014)
-- destroys block_position / tx_hash / contract_address / log_index data while
-- leaving event_key, chain, event_type, and order_id intact.
--
-- Loaded by migration-rollback-data.test.ts AFTER migration 014 has been applied.

INSERT INTO processed_events (
    event_key, chain, event_type, order_id,
    block_position, tx_hash, contract_address, log_index
) VALUES
    ('ethereum:0xTX01:12000:OrderCreated',
     'ethereum', 'OrderCreated', NULL,
     12000,
     '0x' || LPAD('tx01', 64, '0'),
     '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
     0),

    ('ethereum:0xTX02:12001:OrderClaimed',
     'ethereum', 'OrderClaimed', NULL,
     12001,
     '0x' || LPAD('tx02', 64, '0'),
     '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
     1),

    ('soroban:LEDGER990:990:OrderCreated',
     'soroban', 'OrderCreated', NULL,
     990,
     '0x' || LPAD('sorotx01', 64, '0'),
     NULL,
     NULL),

    ('solana:SLOT5000:5000:OrderRefunded',
     'solana', 'OrderRefunded', NULL,
     5000,
     '0x' || LPAD('solanatx01', 64, '0'),
     NULL,
     NULL);
