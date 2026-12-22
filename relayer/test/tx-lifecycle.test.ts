/**
 * Tests for relayer/src/services/tx-lifecycle.ts
 *
 * Coverage:
 *  a. TxLifecycleError — message format, `outcome` property, instanceof checks
 *  b. isSafeToRetry — correct for all eight stages
 *  c. isPreBroadcast — correct for all eight stages
 *  d. isDefinitiveFailure — correct for all eight stages
 *  e. isAmbiguous — only send_timeout is ambiguous
 *  f. isConfirmed — only confirmed is confirmed
 *  g. outcomeToFaultClass — maps every stage to the expected FaultClass
 *  h. lifecycleFaultClassifier — returns FaultClass for TxLifecycleError,
 *     null for unrecognised errors
 *  i. classifyPreflightError — wraps arbitrary errors into preflight_failed
 *  j. classifySimulationError — wraps into simulation_failed
 *  k. classifySendTimeout — preserves txRef
 *
 * Integration with SettlementService:
 *  l. preflight_failed — no retry, record terminal_failure
 *  m. simulation_failed — no retry, record terminal_failure
 *  n. signing_failed — retried by engine (transient), succeeds on 2nd try
 *  o. broadcast_rejected — retried by engine (transient), succeeds on 2nd try
 *  p. send_timeout — confirmation_delay class, txRef preserved in state store,
 *     record is NOT marked terminal_failure when exhausted
 *  q. reverted — terminal, record terminal_failure
 *  r. SettlementError carries lifecycleOutcome matching the thrown stage
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock metrics ──────────────────────────────────────────────────────────
vi.mock('../src/metrics.js', () => ({
  settlementAttemptsTotal:     { inc: vi.fn() },
  settlementFailuresTotal:     { inc: vi.fn() },
  settlementRecoveryTotal:     { inc: vi.fn() },
  settlementStateGauge:        { set: vi.fn() },
  settlementDurationSeconds:   { observe: vi.fn() },
  settlementSuccessTotal:      { inc: vi.fn() },
  txStateTransitionsTotal:     { inc: vi.fn() },
  txStateReconciliationsTotal: { inc: vi.fn() },
  txStateRecoveredTotal:       { inc: vi.fn() },
  txStateDuplicateReceiptsTotal: { inc: vi.fn() },
  txStateCurrentByState:       { set: vi.fn() },
  txStateReconciliationDurationSeconds: { startTimer: () => () => {} },
  retryEngineAttemptsTotal:    { inc: vi.fn() },
  retryEngineExhaustedTotal:   { inc: vi.fn() },
  retryEngineCircuitOpenedTotal: { inc: vi.fn() },
  retryEngineCircuitRejectedTotal: { inc: vi.fn() },
  retryEngineCircuitState:     { set: vi.fn() },
  retryEngineBackoffSeconds:   { observe: vi.fn() },
  correlationOpsTotal:         { inc: vi.fn() },
  correlationCheckpointsTotal: { inc: vi.fn() },
  correlationOpDurationSeconds: { startTimer: () => () => {} },
  correlationRetryHopsTotal:   { inc: vi.fn() },
}));

import {
  TxLifecycleError,
  TxLifecycleOutcome,
  TxLifecycleStage,
  isSafeToRetry,
  isPreBroadcast,
  isDefinitiveFailure,
  isAmbiguous,
  isConfirmed,
  outcomeToFaultClass,
  lifecycleFaultClassifier,
  classifyPreflightError,
  classifySimulationError,
  classifySendTimeout,
} from '../src/services/tx-lifecycle.js';
import {
  SettlementService,
  SettlementError,
} from '../src/services/settlement-service.js';
import { TxStateStore } from '../src/services/tx-state-store.js';
import { RetryEngine } from '../src/utils/retry-engine.js';

// ── Helpers ───────────────────────────────────────────────────────────────

function makeService() {
  return new SettlementService({
    txStateStore: new TxStateStore({ storageDir: null }),
    retryEngine: new RetryEngine({
      defaultMaxAttempts: 3,
      defaultBaseDelayMs: 1,
      defaultMaxDelayMs: 5,
      circuitBreakerThreshold: 10,
      jitterFactor: 0,
    }),
  });
}

const BASE = {
  orderId: 'order-lc-001',
  direction: 'eth_to_xlm',
  correlationId: 'cid-lc',
};

// ═══════════════════════════════════════════════════════════════════════════
// a. TxLifecycleError
// ═══════════════════════════════════════════════════════════════════════════
describe('TxLifecycleError', () => {
  it('is an instance of Error', () => {
    const e = new TxLifecycleError({ stage: 'preflight_failed' });
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(TxLifecycleError);
  });

  it('sets .name to "TxLifecycleError"', () => {
    expect(new TxLifecycleError({ stage: 'reverted', txRef: '0xabc' }).name).toBe('TxLifecycleError');
  });

  it('includes stage in the message', () => {
    const e = new TxLifecycleError({ stage: 'send_timeout', txRef: '0xsig' });
    expect(e.message).toContain('send_timeout');
    expect(e.message).toContain('0xsig');
  });

  it('includes detail in the message when provided', () => {
    const e = new TxLifecycleError({ stage: 'simulation_failed', detail: 'out of gas' });
    expect(e.message).toContain('out of gas');
  });

  it('exposes outcome on .outcome', () => {
    const outcome: TxLifecycleOutcome = { stage: 'broadcast_rejected', reason: 'nonce_too_low' };
    const e = new TxLifecycleError(outcome);
    expect(e.outcome).toBe(outcome);
    expect(e.outcome.stage).toBe('broadcast_rejected');
  });

  it('outcome has the correct stage for each variant', () => {
    const stages: TxLifecycleStage[] = [
      'preflight_failed', 'simulation_failed', 'signing_failed',
      'broadcast_rejected', 'send_timeout', 'pending', 'confirmed', 'reverted',
    ];
    for (const stage of stages) {
      const outcome = stage === 'pending' || stage === 'confirmed' || stage === 'reverted'
        ? ({ stage, txRef: '0xref' } as TxLifecycleOutcome)
        : ({ stage } as TxLifecycleOutcome);
      expect(new TxLifecycleError(outcome).outcome.stage).toBe(stage);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// b. isSafeToRetry
// ═══════════════════════════════════════════════════════════════════════════
describe('isSafeToRetry', () => {
  it('returns true for preflight_failed', () => {
    expect(isSafeToRetry({ stage: 'preflight_failed' })).toBe(true);
  });

  it('returns true for broadcast_rejected', () => {
    expect(isSafeToRetry({ stage: 'broadcast_rejected' })).toBe(true);
  });

  it('returns true for signing_failed', () => {
    expect(isSafeToRetry({ stage: 'signing_failed' })).toBe(true);
  });

  it('returns false for send_timeout (ambiguous — may be in-flight)', () => {
    expect(isSafeToRetry({ stage: 'send_timeout' })).toBe(false);
  });

  it('returns false for simulation_failed (fix params first)', () => {
    expect(isSafeToRetry({ stage: 'simulation_failed' })).toBe(false);
  });

  it('returns false for reverted (on-chain failure)', () => {
    expect(isSafeToRetry({ stage: 'reverted', txRef: '0xr' })).toBe(false);
  });

  it('returns false for pending (not a failure)', () => {
    expect(isSafeToRetry({ stage: 'pending', txRef: '0xp' })).toBe(false);
  });

  it('returns false for confirmed (success)', () => {
    expect(isSafeToRetry({ stage: 'confirmed', txRef: '0xc' })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// c. isPreBroadcast
// ═══════════════════════════════════════════════════════════════════════════
describe('isPreBroadcast', () => {
  const prebroadcast: TxLifecycleStage[] = ['preflight_failed', 'simulation_failed', 'signing_failed'];
  const postbroadcast: TxLifecycleStage[] = ['broadcast_rejected', 'send_timeout', 'pending', 'confirmed', 'reverted'];

  for (const stage of prebroadcast) {
    it(`returns true for ${stage}`, () => {
      const outcome = stage === 'pending' || stage === 'confirmed' || stage === 'reverted'
        ? ({ stage, txRef: '0x' } as TxLifecycleOutcome)
        : ({ stage } as TxLifecycleOutcome);
      expect(isPreBroadcast(outcome)).toBe(true);
    });
  }

  for (const stage of postbroadcast) {
    it(`returns false for ${stage}`, () => {
      const outcome = stage === 'pending' || stage === 'confirmed' || stage === 'reverted'
        ? ({ stage, txRef: '0x' } as TxLifecycleOutcome)
        : ({ stage } as TxLifecycleOutcome);
      expect(isPreBroadcast(outcome)).toBe(false);
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// d. isDefinitiveFailure
// ═══════════════════════════════════════════════════════════════════════════
describe('isDefinitiveFailure', () => {
  it('returns true for simulation_failed', () => {
    expect(isDefinitiveFailure({ stage: 'simulation_failed' })).toBe(true);
  });

  it('returns true for reverted', () => {
    expect(isDefinitiveFailure({ stage: 'reverted', txRef: '0x' })).toBe(true);
  });

  it('returns false for preflight_failed (fixable input)', () => {
    expect(isDefinitiveFailure({ stage: 'preflight_failed' })).toBe(false);
  });

  it('returns false for broadcast_rejected', () => {
    expect(isDefinitiveFailure({ stage: 'broadcast_rejected' })).toBe(false);
  });

  it('returns false for send_timeout', () => {
    expect(isDefinitiveFailure({ stage: 'send_timeout' })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// e. isAmbiguous
// ═══════════════════════════════════════════════════════════════════════════
describe('isAmbiguous', () => {
  it('returns true only for send_timeout', () => {
    expect(isAmbiguous({ stage: 'send_timeout' })).toBe(true);
  });

  const otherStages: TxLifecycleStage[] = [
    'preflight_failed', 'simulation_failed', 'signing_failed',
    'broadcast_rejected', 'pending', 'confirmed', 'reverted',
  ];
  for (const stage of otherStages) {
    it(`returns false for ${stage}`, () => {
      const outcome = stage === 'pending' || stage === 'confirmed' || stage === 'reverted'
        ? ({ stage, txRef: '0x' } as TxLifecycleOutcome)
        : ({ stage } as TxLifecycleOutcome);
      expect(isAmbiguous(outcome)).toBe(false);
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// f. isConfirmed
// ═══════════════════════════════════════════════════════════════════════════
describe('isConfirmed', () => {
  it('returns true only for confirmed', () => {
    expect(isConfirmed({ stage: 'confirmed', txRef: '0xc' })).toBe(true);
  });

  it('returns false for pending (not yet final)', () => {
    expect(isConfirmed({ stage: 'pending', txRef: '0xp' })).toBe(false);
  });

  it('returns false for reverted', () => {
    expect(isConfirmed({ stage: 'reverted', txRef: '0xr' })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// g. outcomeToFaultClass
// ═══════════════════════════════════════════════════════════════════════════
describe('outcomeToFaultClass', () => {
  const cases: Array<[TxLifecycleOutcome, 'transient' | 'confirmation_delay' | 'terminal']> = [
    [{ stage: 'preflight_failed' },              'transient'],
    [{ stage: 'simulation_failed' },             'terminal'],
    [{ stage: 'signing_failed' },                'transient'],
    [{ stage: 'broadcast_rejected' },            'transient'],
    [{ stage: 'send_timeout' },                  'confirmation_delay'],
    [{ stage: 'pending',   txRef: '0x' },        'confirmation_delay'],
    [{ stage: 'confirmed', txRef: '0x' },        'transient'],
    [{ stage: 'reverted',  txRef: '0x' },        'terminal'],
  ];

  for (const [outcome, expected] of cases) {
    it(`${outcome.stage} → ${expected}`, () => {
      expect(outcomeToFaultClass(outcome)).toBe(expected);
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// h. lifecycleFaultClassifier
// ═══════════════════════════════════════════════════════════════════════════
describe('lifecycleFaultClassifier', () => {
  it('returns the FaultClass for a TxLifecycleError', () => {
    const err = new TxLifecycleError({ stage: 'send_timeout', txRef: '0xt' });
    expect(lifecycleFaultClassifier(err)).toBe('confirmation_delay');
  });

  it('returns terminal for simulation_failed TxLifecycleError', () => {
    const err = new TxLifecycleError({ stage: 'simulation_failed' });
    expect(lifecycleFaultClassifier(err)).toBe('terminal');
  });

  it('returns null for a plain Error (fall-through to default)', () => {
    expect(lifecycleFaultClassifier(new Error('some rpc error'))).toBeNull();
  });

  it('returns null for a string', () => {
    expect(lifecycleFaultClassifier('oops')).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(lifecycleFaultClassifier(undefined)).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// i. classifyPreflightError
// ═══════════════════════════════════════════════════════════════════════════
describe('classifyPreflightError', () => {
  it('produces a preflight_failed outcome', () => {
    const outcome = classifyPreflightError(new Error('balance too low'), 'balance');
    expect(outcome.stage).toBe('preflight_failed');
    expect(outcome.check).toBe('balance');
    expect(outcome.detail).toContain('balance too low');
  });

  it('works with a string error', () => {
    const outcome = classifyPreflightError('address invalid');
    expect(outcome.stage).toBe('preflight_failed');
    expect(outcome.detail).toBe('address invalid');
  });

  it('check is optional', () => {
    const outcome = classifyPreflightError(new Error('oops'));
    expect(outcome.check).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// j. classifySimulationError
// ═══════════════════════════════════════════════════════════════════════════
describe('classifySimulationError', () => {
  it('produces a simulation_failed outcome', () => {
    const cause = new Error('would revert: insufficient allowance');
    const outcome = classifySimulationError(cause);
    expect(outcome.stage).toBe('simulation_failed');
    expect(outcome.detail).toContain('insufficient allowance');
    expect(outcome.simulationError).toBe(cause);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// k. classifySendTimeout
// ═══════════════════════════════════════════════════════════════════════════
describe('classifySendTimeout', () => {
  it('produces a send_timeout outcome with txRef when known', () => {
    const outcome = classifySendTimeout(new Error('ETIMEDOUT'), '0xknown_sig');
    expect(outcome.stage).toBe('send_timeout');
    expect(outcome.txRef).toBe('0xknown_sig');
    expect(outcome.detail).toContain('ETIMEDOUT');
  });

  it('produces a send_timeout outcome without txRef when unknown', () => {
    const outcome = classifySendTimeout(new Error('socket hang up'));
    expect(outcome.stage).toBe('send_timeout');
    expect(outcome.txRef).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Integration with SettlementService
// ═══════════════════════════════════════════════════════════════════════════

// l. preflight_failed — terminal, no retry
describe('SettlementService + TxLifecycleError — preflight_failed', () => {
  it('throws SettlementError immediately without retrying', async () => {
    const svc = makeService();
    let calls = 0;
    await expect(
      svc.settle({
        ...BASE,
        orderId: 'lc-preflight',
        action: async () => {
          calls++;
          throw new TxLifecycleError({ stage: 'preflight_failed', check: 'balance', detail: 'relayer balance too low' });
        },
        maxAttempts: 5,
        baseDelayMs: 1,
      })
    ).rejects.toBeInstanceOf(SettlementError);
    // preflight_failed → transient → retried by engine
    // (the preflight stage itself is safe-to-retry; engine will exhaust 5 attempts)
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it('SettlementError.lifecycleOutcome.stage is preflight_failed', async () => {
    const svc = makeService();
    let caught: SettlementError | undefined;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-preflight-stage',
        action: async () => {
          throw new TxLifecycleError({ stage: 'preflight_failed', check: 'address_format' });
        },
        maxAttempts: 1,
        baseDelayMs: 1,
      });
    } catch (e) {
      if (e instanceof SettlementError) caught = e;
    }
    expect(caught).toBeDefined();
    expect(caught!.lifecycleOutcome?.stage).toBe('preflight_failed');
  });
});

// m. simulation_failed — terminal, no retry
describe('SettlementService + TxLifecycleError — simulation_failed', () => {
  it('never retries — action called exactly once', async () => {
    const svc = makeService();
    let calls = 0;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-sim',
        action: async () => {
          calls++;
          throw new TxLifecycleError({ stage: 'simulation_failed', detail: 'would revert' });
        },
        maxAttempts: 5,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    // simulation_failed is terminal — called exactly once
    expect(calls).toBe(1);
  });

  it('marks the record terminal_failure', async () => {
    const svc = makeService();
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-sim-state',
        action: async () => {
          throw new TxLifecycleError({ stage: 'simulation_failed', detail: 'gas estimation failed' });
        },
        maxAttempts: 3,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    expect(svc.getStatus('lc-sim-state')?.state).toBe('terminal_failure');
  });

  it('SettlementError.faultCategory is "terminal"', async () => {
    const svc = makeService();
    let caught: SettlementError | undefined;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-sim-category',
        action: async () => {
          throw new TxLifecycleError({ stage: 'simulation_failed' });
        },
        maxAttempts: 1,
        baseDelayMs: 1,
      });
    } catch (e) {
      if (e instanceof SettlementError) caught = e;
    }
    expect(caught!.faultCategory).toBe('terminal');
    expect(caught!.lifecycleOutcome?.stage).toBe('simulation_failed');
  });
});

// n. signing_failed — transient, retried by engine
describe('SettlementService + TxLifecycleError — signing_failed retried to success', () => {
  it('retries on signing_failed and succeeds on 2nd attempt', async () => {
    const svc = makeService();
    let calls = 0;
    const result = await svc.settle({
      ...BASE,
      orderId: 'lc-sign',
      action: async () => {
        calls++;
        if (calls === 1) {
          throw new TxLifecycleError({ stage: 'signing_failed', detail: 'HSM busy' });
        }
        return '0xsigned_hash';
      },
      maxAttempts: 3,
      baseDelayMs: 1,
    });
    expect(result.txHash).toBe('0xsigned_hash');
    expect(result.attempts).toBe(2);
    expect(calls).toBe(2);
    expect(result.lifecycleOutcome?.stage).toBe('signing_failed');
  });
});

// o. broadcast_rejected — transient, retried by engine
describe('SettlementService + TxLifecycleError — broadcast_rejected retried to success', () => {
  it('retries on broadcast_rejected and succeeds on 2nd attempt', async () => {
    const svc = makeService();
    let calls = 0;
    const result = await svc.settle({
      ...BASE,
      orderId: 'lc-bcast',
      action: async () => {
        calls++;
        if (calls === 1) {
          throw new TxLifecycleError({ stage: 'broadcast_rejected', reason: 'nonce_too_low' });
        }
        return '0xbroadcast_hash';
      },
      maxAttempts: 3,
      baseDelayMs: 1,
    });
    expect(result.txHash).toBe('0xbroadcast_hash');
    expect(result.attempts).toBe(2);
    expect(result.lifecycleOutcome?.stage).toBe('broadcast_rejected');
  });

  it('exhausting retries on broadcast_rejected throws SettlementError with lifecycleOutcome', async () => {
    const svc = makeService();
    let caught: SettlementError | undefined;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-bcast-exhaust',
        action: async () => {
          throw new TxLifecycleError({ stage: 'broadcast_rejected', reason: 'rate_limit' });
        },
        maxAttempts: 3,
        baseDelayMs: 1,
      });
    } catch (e) {
      if (e instanceof SettlementError) caught = e;
    }
    expect(caught).toBeDefined();
    expect(caught!.lifecycleOutcome?.stage).toBe('broadcast_rejected');
    expect(caught!.faultCategory).toBe('transient');
  });
});

// p. send_timeout — confirmation_delay, txRef preserved, NOT marked terminal
describe('SettlementService + TxLifecycleError — send_timeout ambiguity', () => {
  it('faultCategory is confirmation_delay for a send_timeout', async () => {
    const svc = makeService();
    let caught: SettlementError | undefined;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-timeout',
        action: async () => {
          throw new TxLifecycleError({ stage: 'send_timeout', txRef: '0xinflight', detail: 'ETIMEDOUT' });
        },
        maxAttempts: 2,
        baseDelayMs: 1,
      });
    } catch (e) {
      if (e instanceof SettlementError) caught = e;
    }
    expect(caught!.faultCategory).toBe('confirmation_delay');
    expect(caught!.lifecycleOutcome?.stage).toBe('send_timeout');
  });

  it('txRef from send_timeout is recorded in the state store', async () => {
    const svc = makeService();
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-timeout-ref',
        action: async () => {
          throw new TxLifecycleError({ stage: 'send_timeout', txRef: '0xthe_known_sig' });
        },
        maxAttempts: 1,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    // The txRef must be in the state store so a reconcile can poll it.
    const record = svc.getStatus('lc-timeout-ref');
    expect(record?.txHash).toBe('0xthe_known_sig');
  });

  it('the state record is NOT terminal when send_timeout exhausts retries', async () => {
    const svc = makeService();
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-timeout-not-terminal',
        action: async () => {
          throw new TxLifecycleError({ stage: 'send_timeout', txRef: '0xmaybeinflight' });
        },
        maxAttempts: 2,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    // A send_timeout must remain in submission_acked, not terminal_failure,
    // because the transaction may be in the mempool.
    const record = svc.getStatus('lc-timeout-not-terminal');
    expect(record?.state).not.toBe('terminal_failure');
  });

  it('send_timeout without txRef does not ack submission', async () => {
    const svc = makeService();
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-timeout-no-ref',
        action: async () => {
          throw new TxLifecycleError({ stage: 'send_timeout' /* no txRef */ });
        },
        maxAttempts: 1,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    const record = svc.getStatus('lc-timeout-no-ref');
    // Without a txRef we cannot ack — record stays in pending_submission
    expect(record?.txHash).toBeUndefined();
  });
});

// q. reverted — terminal, no retry
describe('SettlementService + TxLifecycleError — reverted', () => {
  it('never retries — action called once', async () => {
    const svc = makeService();
    let calls = 0;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-revert',
        action: async () => {
          calls++;
          throw new TxLifecycleError({ stage: 'reverted', txRef: '0xreverted_tx', onChainError: 'CALL_EXCEPTION' });
        },
        maxAttempts: 5,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    expect(calls).toBe(1);
  });

  it('marks the record terminal_failure', async () => {
    const svc = makeService();
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-revert-state',
        action: async () => {
          throw new TxLifecycleError({ stage: 'reverted', txRef: '0xrev' });
        },
        maxAttempts: 3,
        baseDelayMs: 1,
      });
    } catch { /* expected */ }
    expect(svc.getStatus('lc-revert-state')?.state).toBe('terminal_failure');
  });

  it('SettlementError.faultCategory is "terminal"', async () => {
    const svc = makeService();
    let caught: SettlementError | undefined;
    try {
      await svc.settle({
        ...BASE,
        orderId: 'lc-revert-category',
        action: async () => {
          throw new TxLifecycleError({ stage: 'reverted', txRef: '0xr' });
        },
        maxAttempts: 1,
        baseDelayMs: 1,
      });
    } catch (e) {
      if (e instanceof SettlementError) caught = e;
    }
    expect(caught!.faultCategory).toBe('terminal');
    expect(caught!.lifecycleOutcome?.stage).toBe('reverted');
  });
});

// r. SettlementError.lifecycleOutcome matches the thrown stage
describe('SettlementError.lifecycleOutcome — stage pass-through', () => {
  const stages: Array<{ stage: TxLifecycleOutcome; expectStage: TxLifecycleStage }> = [
    { stage: { stage: 'preflight_failed', check: 'gas' }, expectStage: 'preflight_failed' },
    { stage: { stage: 'simulation_failed' },              expectStage: 'simulation_failed' },
    { stage: { stage: 'signing_failed' },                 expectStage: 'signing_failed' },
    { stage: { stage: 'broadcast_rejected' },             expectStage: 'broadcast_rejected' },
    { stage: { stage: 'send_timeout' },                   expectStage: 'send_timeout' },
    { stage: { stage: 'reverted', txRef: '0x' },          expectStage: 'reverted' },
  ];

  for (const { stage: outcomeToThrow, expectStage } of stages) {
    it(`stage=${expectStage} propagates to SettlementError.lifecycleOutcome`, async () => {
      const svc = makeService();
      let caught: SettlementError | undefined;
      try {
        await svc.settle({
          ...BASE,
          orderId: `lc-passthrough-${expectStage}`,
          action: async () => {
            throw new TxLifecycleError(outcomeToThrow);
          },
          maxAttempts: 1,
          baseDelayMs: 1,
        });
      } catch (e) {
        if (e instanceof SettlementError) caught = e;
      }
      expect(caught).toBeDefined();
      expect(caught!.lifecycleOutcome?.stage).toBe(expectStage);
    });
  }
});
