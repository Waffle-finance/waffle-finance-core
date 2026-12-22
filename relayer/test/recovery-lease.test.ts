/**
 * @fileoverview Two-worker lease tests for recovery claiming.
 *
 * Covers the acceptance criteria for horizontally scaled relayers:
 *   - At most one healthy worker owns a given recovery job at a time
 *     (simultaneous acquisition).
 *   - A crashed worker's job becomes eligible after the bounded lease
 *     period (expired lease takeover).
 *   - Lease renewal failure is detected when a lease is taken over
 *     mid-attempt, and a stale owner cannot release the new owner's lease.
 *   - On-chain idempotency remains the second line of defense: a worker
 *     whose lease was lost still completes its in-flight submission exactly
 *     once rather than being aborted into a duplicate.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RecoveryLeaseStore } from '../src/services/recovery/RecoveryLeaseStore.js';
import { RecoveryService } from '../src/services/recovery/RecoveryService.js';
import { RecoveryJobStore } from '../src/services/recovery/RecoveryJobStore.js';
import type {
  IRecoveryOrchestrator,
  RecoveryOrder,
  RecoveryResult,
} from '../src/services/recovery/IRecoveryService.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ok = (): RecoveryResult => ({
  success: true,
  amount: '10',
  chain: 'ethereum',
  timestamp: Date.now(),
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
    ...overrides,
  };
}

describe('RecoveryLeaseStore — two workers', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recovery-lease-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows only one of two workers to acquire the same key simultaneously', () => {
    const workerA = new RecoveryLeaseStore({ storageDir: dir });
    const workerB = new RecoveryLeaseStore({ storageDir: dir });

    const leaseA = workerA.acquire('order:hash-1', 'worker-a', 1_000);
    expect(leaseA).not.toBeNull();
    expect(leaseA!.ownerId).toBe('worker-a');

    // Second worker contends on the same order key and loses.
    expect(workerB.acquire('order:hash-1', 'worker-b', 1_000)).toBeNull();
    // A different order key is unaffected.
    expect(workerB.acquire('order:hash-2', 'worker-b', 1_000)).not.toBeNull();
  });

  it('lets the same owner re-acquire (renew) but not a different owner', () => {
    const workerA = new RecoveryLeaseStore({ storageDir: dir });
    const workerB = new RecoveryLeaseStore({ storageDir: dir });

    workerA.acquire('order:hash-1', 'worker-a', 1_000);
    const again = workerA.acquire('order:hash-1', 'worker-a', 5_000);
    expect(again).not.toBeNull();
    expect(again!.expiresAt).toBeGreaterThan(Date.now() + 4_000);
    expect(workerB.acquire('order:hash-1', 'worker-b', 1_000)).toBeNull();
  });

  it('takes over an expired lease so a crashed worker cannot block forever', async () => {
    const workerA = new RecoveryLeaseStore({ storageDir: dir });
    const workerB = new RecoveryLeaseStore({ storageDir: dir });

    // worker-a acquires then "crashes": no heartbeat, no release.
    workerA.acquire('order:hash-1', 'worker-a', 20);
    expect(workerB.acquire('order:hash-1', 'worker-b', 1_000)).toBeNull();

    await sleep(30); // bounded lease period elapses

    const leaseB = workerB.acquire('order:hash-1', 'worker-b', 1_000);
    expect(leaseB).not.toBeNull();
    expect(leaseB!.ownerId).toBe('worker-b');
    expect(workerB.get('order:hash-1')?.ownerId).toBe('worker-b');
  });

  it('renew extends a live lease and fails after expiry/takeover', async () => {
    const workerA = new RecoveryLeaseStore({ storageDir: dir });
    const workerB = new RecoveryLeaseStore({ storageDir: dir });

    workerA.acquire('order:hash-1', 'worker-a', 1_000);
    expect(workerA.renew('order:hash-1', 'worker-a', 2_000)).toBe(true);
    // Non-owner cannot renew.
    expect(workerB.renew('order:hash-1', 'worker-b', 1_000)).toBe(false);

    // Expired lease taken over by worker B; the old owner can no longer renew.
    workerA.acquire('order:hash-2', 'worker-a', 20);
    await sleep(30);
    expect(workerB.acquire('order:hash-2', 'worker-b', 1_000)).not.toBeNull();
    // Crashed-then-taken-over owner can no longer renew.
    expect(workerA.renew('order:hash-2', 'worker-a', 1_000)).toBe(false);
    expect(workerB.renew('order:hash-2', 'worker-b', 1_000)).toBe(true);
  });

  it('release frees the lease for the owner only', () => {
    const workerA = new RecoveryLeaseStore({ storageDir: dir });
    const workerB = new RecoveryLeaseStore({ storageDir: dir });

    workerA.acquire('order:hash-1', 'worker-a', 1_000);
    // Non-owner release is a no-op.
    workerB.release('order:hash-1', 'worker-b');
    expect(workerB.acquire('order:hash-1', 'worker-b', 1_000)).toBeNull();

    workerA.release('order:hash-1', 'worker-a');
    expect(workerB.acquire('order:hash-1', 'worker-b', 1_000)).not.toBeNull();
  });

  it('enforces single-owner exclusivity with an in-memory store', () => {
    const workerA = new RecoveryLeaseStore({ storageDir: null });
    const workerB = new RecoveryLeaseStore({ storageDir: null });
    expect(workerA.acquire('order:h', 'a', 1_000)).not.toBeNull();
    expect(workerB.acquire('order:h', 'b', 1_000)).toBeNull();
  });
});

describe('RecoveryService — cross-worker lease', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recovery-lease-svc-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('only one worker submits recovery for the same order', async () => {
    // Two workers, each with its own job store instance over the same
    // durable dir — simulating separate processes sharing storage.
    const storeA = new RecoveryJobStore({ storageDir: dir });
    const storeB = new RecoveryJobStore({ storageDir: dir });

    let releaseGate!: (r: RecoveryResult) => void;
    const gate = new Promise<RecoveryResult>((res) => {
      releaseGate = res;
    });
    const executeA = vi.fn().mockReturnValue(gate);
    const executeB = vi.fn().mockResolvedValue(ok());

    const svcA = new RecoveryService({ executeRecovery: executeA } as unknown as IRecoveryOrchestrator, storeA, {
      workerId: 'worker-a',
      leaseTtlMs: 5_000,
    });
    const svcB = new RecoveryService({ executeRecovery: executeB } as unknown as IRecoveryOrchestrator, storeB, {
      workerId: 'worker-b',
      leaseTtlMs: 5_000,
    });

    // Worker A claims and blocks inside the orchestrator (in-flight tx).
    const pA = svcA.executeRecovery(makeOrder(), 'timeout_refund');
    expect(executeA).toHaveBeenCalledTimes(1);

    // Worker B discovers the same candidate but loses the lease race.
    const resB = await svcB.executeRecovery(makeOrder(), 'timeout_refund');
    expect(resB.success).toBe(false);
    expect(resB.error).toMatch(/lease/i);
    expect(executeB).not.toHaveBeenCalled();

    // A finishes; its lease is released cleanly.
    releaseGate(ok());
    const resA = await pA;
    expect(resA.success).toBe(true);
    svcA.stop();
    svcB.stop();
  });

  it('a crashed worker\'s lease expires and another worker takes over', async () => {
    const jobStore = new RecoveryJobStore({ storageDir: dir });
    const execute = vi.fn().mockResolvedValue(ok());

    // Simulate a crashed worker still holding the lease: acquired directly,
    // never released, no heartbeat.
    const crashed = new RecoveryLeaseStore({ storageDir: dir });
    crashed.acquire('order:hash-1', 'dead-worker', 30);

    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, jobStore, {
      workerId: 'live-worker',
      leaseTtlMs: 5_000,
    });
    const order = makeOrder();

    // While the dead worker's lease is live, the attempt is skipped.
    const res1 = await svc.executeRecovery(order, 'timeout_refund');
    expect(res1.success).toBe(false);
    expect(execute).not.toHaveBeenCalled();

    // After the bounded lease period the job is eligible again: the pending
    // request is retried by the monitoring sweep and wins the takeover.
    await sleep(40);
    await svc.processPendingRecoveries();
    expect(execute).toHaveBeenCalledTimes(1);
    svc.stop();
  });

  it('detects lease renewal failure on takeover and does not release the new owner\'s lease', async () => {
    const jobStore = new RecoveryJobStore({ storageDir: dir });
    const leaseA = new RecoveryLeaseStore({ storageDir: dir });
    const leaseB = new RecoveryLeaseStore({ storageDir: dir });
    const renewSpy = vi.spyOn(leaseA, 'renew');

    let releaseGate!: (r: RecoveryResult) => void;
    const gate = new Promise<RecoveryResult>((res) => {
      releaseGate = res;
    });
    const execute = vi.fn().mockReturnValue(gate);

    // Short TTL so heartbeats fire quickly (heartbeat = max(50, ttl/3)).
    const svc = new RecoveryService({ executeRecovery: execute } as unknown as IRecoveryOrchestrator, jobStore, {
      workerId: 'worker-a',
      leaseTtlMs: 300,
      leaseStore: leaseA,
    });

    const p = svc.executeRecovery(makeOrder(), 'timeout_refund');
    expect(execute).toHaveBeenCalledTimes(1);

    // Simulate the lease being lost mid-attempt: remove the lease record
    // (equivalent to expiry+takeover) and let worker B claim the key.
    const leaseDir = join(dir, 'leases');
    for (const f of readdirSync(leaseDir)) {
      if (f.endsWith('.json')) unlinkSync(join(leaseDir, f));
    }
    const taken = leaseB.acquire('order:hash-1', 'worker-b', 5_000);
    expect(taken).not.toBeNull();

    // Wait for at least one heartbeat; renewal must now fail.
    await vi.waitFor(() => {
      expect(renewSpy.mock.results.some((r) => r.value === false)).toBe(true);
    }, { timeout: 2_000, interval: 20 });

    // The in-flight submission still completes exactly once (chain
    // idempotency is the second line of defense), and worker A's release
    // must NOT free worker B's lease.
    releaseGate(ok());
    const res = await p;
    expect(res.success).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(leaseB.get('order:hash-1')?.ownerId).toBe('worker-b');
    svc.stop();
  });
});
