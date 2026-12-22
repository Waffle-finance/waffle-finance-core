/**
 * @fileoverview Attempt-history tests for the recovery service.
 *
 * Covers the acceptance criteria:
 *   - Each recovery attempt can be correlated with its job and outcome
 *     category (repeated transient failure, successful transaction, and
 *     timeout/ambiguous after submission).
 *   - Attempt history is bounded (per-job cap + retention) and contains no
 *     preimage or credential-bearing values.
 *   - A sanitized diagnostic query exposes one job's history.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RecoveryAttemptStore } from '../src/services/recovery/RecoveryAttemptStore.js';
import type { RecoveryAttemptRecord } from '../src/services/recovery/RecoveryAttemptStore.js';
import { RecoveryService } from '../src/services/recovery/RecoveryService.js';
import { RecoveryJobStore } from '../src/services/recovery/RecoveryJobStore.js';
import type {
  IRecoveryOrchestrator,
  RecoveryOrder,
  RecoveryResult,
} from '../src/services/recovery/IRecoveryService.js';

const transient = (): RecoveryResult => ({
  success: false,
  errorType: 'transient',
  error: 'estimate reverted: 0x' + 'a'.repeat(64),
  chain: 'ethereum',
  timestamp: 0,
});
const success = (txHash = '0x' + 'b'.repeat(64)): RecoveryResult => ({
  success: true,
  txHash,
  amount: '10',
  chain: 'ethereum',
  timestamp: 0,
});

function makeOrder(overrides: Partial<RecoveryOrder> = {}): RecoveryOrder {
  return {
    publicId: 'wf_1',
    orderHash: 'hash-1',
    status: 'expired',
    srcChain: 'ethereum',
    dstChain: 'stellar',
    srcTimelock: 1,
    dstTimelock: 1,
    makingAmount: '10',
    srcAsset: 'ETH',
    takerAsset: 'XLM',
    metadata: {
      preimage: '0xORDER_PREIMAGE_SECRET',
      signingKey: '0xSIGNER_SECRET',
      refundAddress: '0xrefund',
    },
    ...overrides,
  };
}

function makeRecord(overrides: Partial<RecoveryAttemptRecord> = {}): RecoveryAttemptRecord {
  return {
    jobId: 'recovery_1',
    orderId: 'wf_1',
    orderHash: 'hash-1',
    attempt: 1,
    outcome: 'transient',
    startedAt: 1_000,
    finishedAt: 1_050,
    durationMs: 50,
    ...overrides,
  };
}

describe('RecoveryAttemptStore — bounds, retention, sanitization', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recovery-attempts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends records per job and round-trips across store instances', () => {
    const store = new RecoveryAttemptStore({ storageDir: dir });
    store.record(makeRecord({ attempt: 1, outcome: 'transient' }));
    store.record(makeRecord({ attempt: 2, outcome: 'success', txRef: '0xtx' }));
    store.record(makeRecord({ jobId: 'recovery_2', orderId: 'wf_2' }));

    const after = new RecoveryAttemptStore({ storageDir: dir });
    const history = after.list('recovery_1');
    expect(history).toHaveLength(2);
    expect(history[0].attempt).toBe(1);
    expect(history[0].outcome).toBe('transient');
    expect(history[1].outcome).toBe('success');
    expect(history[1].txRef).toBe('0xtx');
    expect(after.list('recovery_2')).toHaveLength(1);
    expect(after.list('unknown')).toHaveLength(0);
  });

  it('caps retained records per job, dropping the oldest', () => {
    const store = new RecoveryAttemptStore({ storageDir: dir, maxRecordsPerJob: 3 });
    for (let i = 1; i <= 5; i++) {
      store.record(makeRecord({ attempt: i, startedAt: i * 100, finishedAt: i * 100 + 1 }));
    }
    const history = store.list('recovery_1');
    expect(history).toHaveLength(3);
    expect(history.map((r) => r.attempt)).toEqual([3, 4, 5]);
  });

  it('prunes records older than the retention window', () => {
    let now = 1_000_000;
    const store = new RecoveryAttemptStore({
      storageDir: dir,
      now: () => now,
      retentionMs: 1_000,
    });
    store.record(makeRecord({ attempt: 1, finishedAt: 999_500 })); // expires at now=1_000_600
    store.record(makeRecord({ attempt: 2, finishedAt: now }));
    now = 1_000_600;
    store.record(makeRecord({ attempt: 3, finishedAt: now }));
    const history = store.list('recovery_1');
    expect(history.map((r) => r.attempt)).toEqual([2, 3]);
  });

  it('sanitizes error detail and never stores secrets', () => {
    const store = new RecoveryAttemptStore({ storageDir: dir });
    store.record(
      makeRecord({
        outcome: 'terminal',
        error: 'revert 0x' + 'f'.repeat(64) + ' preimage=0x' + 'e'.repeat(64),
      }),
    );
    const history = store.list('recovery_1');
    expect(history[0].error).toBeDefined();
    expect(history[0].error).not.toContain('f'.repeat(64));
    expect(history[0].error).not.toContain('e'.repeat(64));
    expect(history[0].error).toContain('[REDACTED_SECRET]');

    // On-disk payload carries no secret material at all.
    const files = readdirSync(join(dir, 'attempts'));
    const raw = files.map((f) => readFileSync(join(dir, 'attempts', f), 'utf-8')).join('\n');
    expect(raw).not.toContain('ORDER_PREIMAGE_SECRET');
    expect(raw).not.toContain('SIGNER_SECRET');
  });
});

describe('RecoveryService — attempt history', () => {
  let dir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    dir = mkdtempSync(join(tmpdir(), 'recovery-attempts-svc-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records each attempt correlated with the job across repeated transient failures', async () => {
    const execute = vi.fn().mockResolvedValue(transient());
    const store = new RecoveryJobStore({ storageDir: dir });
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, store);

    await svc.executeRecovery(makeOrder(), 'timeout_refund'); // attempt 1
    const jobId = svc.getRecoveryRequests('hash-1')[0].id;

    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(5_000); // past retry backoff
      await svc.processPendingRecoveries();
    }

    const history = svc.getAttemptHistory(jobId);
    expect(history).toHaveLength(3);
    expect(history.map((r) => r.jobId)).toEqual([jobId, jobId, jobId]);
    expect(history.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(history.every((r) => r.outcome === 'transient')).toBe(true);
    expect(history.every((r) => r.orderHash === 'hash-1')).toBe(true);
    expect(history[0].durationMs).toBeGreaterThanOrEqual(0);
    svc.stop();
  });

  it('records a successful attempt with its transaction reference', async () => {
    const txHash = '0x' + 'c'.repeat(64);
    const execute = vi.fn().mockResolvedValue(success(txHash));
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator);

    await svc.executeRecovery(makeOrder(), 'timeout_refund');
    const jobId = svc.getRecoveryRequests('hash-1')[0].id;

    const history = svc.getAttemptHistory(jobId);
    expect(history).toHaveLength(1);
    expect(history[0].outcome).toBe('success');
    expect(history[0].txRef).toBe(txHash);
    expect(history[0].attempt).toBe(1);
    svc.stop();
  });

  it('records an ambiguous outcome when submission times out / throws', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('broadcast timeout'));
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator);

    await svc.executeRecovery(makeOrder(), 'timeout_refund');
    const jobId = svc.getRecoveryRequests('hash-1')[0].id;

    const history = svc.getAttemptHistory(jobId);
    expect(history).toHaveLength(1);
    // A throw after submission is ambiguous — never auto-classified as a
    // clean failure, matching the "inspect chain state" handling.
    expect(history[0].outcome).toBe('ambiguous');
    expect(history[0].txRef).toBeUndefined();
    expect(history[0].error).toContain('inspect chain state');
    svc.stop();
  });

  it('persists attempt history durably and exposes it via the diagnostic query', async () => {
    const execute = vi.fn().mockResolvedValue(success());
    const store = new RecoveryJobStore({ storageDir: dir });
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, store);

    await svc.executeRecovery(makeOrder(), 'timeout_refund');
    const jobId = svc.getRecoveryRequests('hash-1')[0].id;
    svc.stop();

    // Simulate restart: a fresh service on the same durable dir can still
    // answer the diagnostic query for the finished job.
    const after = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, store);
    const history = after.getAttemptHistory(jobId);
    expect(history).toHaveLength(1);
    expect(history[0].outcome).toBe('success');
    expect(history[0].jobId).toBe(jobId);
    after.stop();
  });

  it('attempt history contains no preimage or credential-bearing values', async () => {
    const execute = vi.fn().mockResolvedValue(transient());
    const store = new RecoveryJobStore({ storageDir: dir });
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, store);

    await svc.executeRecovery(makeOrder(), 'timeout_refund');
    const jobId = svc.getRecoveryRequests('hash-1')[0].id;
    svc.stop();

    const attemptDir = join(dir, 'attempts');
    const files = readdirSync(attemptDir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    const raw = files.map((f) => readFileSync(join(attemptDir, f), 'utf-8')).join('\n');
    expect(raw).not.toContain('ORDER_PREIMAGE_SECRET');
    expect(raw).not.toContain('SIGNER_SECRET');
    expect(raw).not.toContain('preimage');

    // The diagnostic query returns the same sanitized shape.
    const history = svc.getAttemptHistory(jobId);
    expect(JSON.stringify(history)).not.toContain('ORDER_PREIMAGE_SECRET');
  });
});
