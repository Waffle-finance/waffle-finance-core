import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calculateJobRetryDelay,
  classifyJobFailure,
  JobManagerService,
  resolveJobRetryScope,
  type Job,
} from '../src/services/job-manager/index.js';
import type { FaultClass } from '../src/utils/retry-engine.js';

const makeJob = (id: string, overrides: Partial<Job> = {}): Job => ({
  id,
  type: 'recovery',
  priority: 1,
  status: 'pending',
  payload: {},
  createdAt: Date.now(),
  retryCount: 0,
  maxRetries: 1,
  ...overrides,
});

let jobManager: JobManagerService | undefined;

afterEach(() => {
  jobManager?.stop();
  jobManager = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('job retry backoff policy', () => {
  it('uses bounded exponential delay, jitter, and a longer confirmation delay', () => {
    expect(calculateJobRetryDelay(1, 'transient', () => 0.5)).toBe(1_000);
    expect(calculateJobRetryDelay(2, 'transient', () => 0.5)).toBe(2_000);
    expect(calculateJobRetryDelay(1, 'confirmation_delay', () => 0.5)).toBe(3_000);
    expect(calculateJobRetryDelay(100, 'transient', () => 1)).toBe(30_000);
    expect(() => calculateJobRetryDelay(1, 'terminal')).toThrow(RangeError);
  });

  it.each([
    [new Error('ECONNRESET'), 'ethereum', 'transient'],
    [new Error('nonce too low'), 'ethereum', 'confirmation_delay'],
    [new TypeError('invalid input'), 'ethereum', 'terminal'],
    [new TypeError('fetch failed'), 'ethereum', 'transient'],
    [Object.assign(new Error('bad request'), { status: 400 }), 'solana', 'terminal'],
  ] as Array<[unknown, string, FaultClass]>)(
    'classifies %s on %s as %s',
    (error, chain, expected) => {
      expect(classifyJobFailure(error, chain)).toBe(expected);
    },
  );

  it('fingerprints provider identifiers instead of exposing them in scope diagnostics', () => {
    const scope = resolveJobRetryScope(makeJob('scoped', {
      retryScope: { chain: 'ethereum', provider: 'https://rpc.example/api-key-secret' },
    }));

    expect(scope.chain).toBe('ethereum');
    expect(scope.providerFingerprint).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(scope)).not.toContain('api-key-secret');
  });

  it('backs off one provider scope while healthy providers and chains keep running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    jobManager = new JobManagerService({ tickIntervalMs: 10, limits: { global: 1 } });

    const started: string[] = [];
    jobManager.registerExecutor('recovery', async (job) => {
      started.push(job.id);
      if (job.id === 'a-ethereum-outage') throw new Error('ECONNRESET');
    });

    const providerA = { chain: 'ethereum', provider: 'rpc-a' };
    await jobManager.submitJobs([
      makeJob('a-ethereum-outage', { retryScope: providerA }),
      makeJob('b-ethereum-same-provider', { retryScope: providerA }),
      makeJob('c-ethereum-other-provider', {
        retryScope: { chain: 'ethereum', provider: 'rpc-b' },
      }),
      makeJob('d-stellar-healthy', {
        retryScope: { chain: 'stellar', provider: 'horizon-a' },
      }),
    ]);

    jobManager.start();
    await vi.advanceTimersByTimeAsync(10);

    expect(started).toEqual([
      'a-ethereum-outage',
      'c-ethereum-other-provider',
      'd-stellar-healthy',
    ]);
    expect(jobManager.getJob('a-ethereum-outage')).toMatchObject({
      status: 'pending',
      retryCount: 1,
      failureClass: 'transient',
      nextRetryAt: Date.now() + 1_000,
    });
    expect(jobManager.getJob('b-ethereum-same-provider')).toMatchObject({
      retryScopeFailureClass: 'transient',
      nextRetryAt: Date.now() + 1_000,
    });
  });

  it('does not retry permanent validation failures even when retries are configured', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    jobManager = new JobManagerService({ tickIntervalMs: 10 });

    let attempts = 0;
    jobManager.registerExecutor('recovery', async () => {
      attempts++;
      throw new TypeError('invalid input');
    });
    await jobManager.submitJob(makeJob('invalid-recovery', {
      retryScope: { chain: 'ethereum', provider: 'rpc-a' },
      maxRetries: 5,
    }));

    jobManager.start();
    await vi.advanceTimersByTimeAsync(10);

    expect(attempts).toBe(1);
    expect(jobManager.getJob('invalid-recovery')).toMatchObject({
      status: 'failed',
      retryCount: 0,
      failureClass: 'terminal',
    });
    expect(jobManager.getJob('invalid-recovery')?.nextRetryAt).toBeUndefined();
  });
});
