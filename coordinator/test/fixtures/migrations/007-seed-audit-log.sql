-- Fixture: seed representative audit_log rows before testing that migration 007
-- cannot be rolled back without data loss.
--
-- Loaded by migration-rollback-data.test.ts AFTER the audit_log table exists
-- (i.e. after 007_audit_log has been applied) to prove:
--   1. The rows are readable and structurally valid.
--   2. Any "rollback" of 007 (DROP TABLE audit_log) necessarily destroys them.
--   3. The rollback tooling must refuse or loudly document that action.

INSERT INTO audit_log (schema_version, event_type, order_id, request_id, payload_json)
VALUES
    (1, 'order.announced',
     'wf_0x' || LPAD('a1', 64, '0'),
     'req-' || LPAD('1', 36, '0'),
     '{"detail":"order created","errorMessage":null,"serviceVersion":"1.0.0"}'),

    (1, 'system.startup',
     NULL,
     NULL,
     '{"detail":"coordinator started","errorMessage":null,"serviceVersion":"1.0.0"}'),

    (1, 'order.completed',
     'wf_0x' || LPAD('a1', 64, '0'),
     'req-' || LPAD('2', 36, '0'),
     '{"detail":"order reached completed status","errorMessage":null,"serviceVersion":"1.0.0"}'),

    (1, 'order.failed',
     'wf_0x' || LPAD('b2', 64, '0'),
     'req-' || LPAD('3', 36, '0'),
     '{"detail":"order failed due to timeout","errorMessage":"src timelock elapsed","serviceVersion":"1.0.0"}'),

    (1, 'system.shutdown',
     NULL,
     NULL,
     '{"detail":"graceful shutdown","errorMessage":null,"serviceVersion":"1.0.0"}');
